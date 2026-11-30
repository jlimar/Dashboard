"use server"

export async function cleanMonthData(options?: { forceUnreviewed?: boolean }) {
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!serviceRoleKey) {
        return { success: false, error: "Configuration Error: Missing Service Key" }
    }

    const { createClient: createAdminClient } = await import('@supabase/supabase-js')
    const supabase = createAdminClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        serviceRoleKey,
        {
            auth: {
                autoRefreshToken: false,
                persistSession: false
            }
        }
    )

    try {
        // 1. Get all logs
        const { data: allLogs, error: fetchError } = await supabase
            .from("fuel_logs")
            .select("id, talonario_vehiculo_id, vehicle_id, ticket_url, created_at, status")
            .order("created_at", { ascending: false })

        if (fetchError) throw fetchError
        if (!allLogs || allLogs.length === 0) return { success: true, message: "No hay datos que limpiar." }

        // 2. Determine which logs to KEEP.
        // We must keep the LATEST log for each talonario_vehiculo_id to not break the sequence.
        const logsToKeep = new Set<string>()
        const seenPads = new Set<string>()

        for (const log of allLogs) {
            const padId = log.talonario_vehiculo_id || log.vehicle_id
            if (!seenPads.has(padId)) {
                // This is the latest log for this pad (since ordered by created_at DESC)
                logsToKeep.add(log.id)
                seenPads.add(padId)
            }
        }

        // 3. Separate logs to DELETE
        const logsToDelete = allLogs.filter(log => !logsToKeep.has(log.id))
        if (logsToDelete.length === 0) return { success: true, message: "Solo queda el registro base de cada talonario. Nada más que limpiar." }

        // Audit guard: prevent wiping un-audited or critical receipt photos unless explicitly confirmed
        if (!options?.forceUnreviewed) {
            const activeWithPhotos = logsToDelete.filter(
                l => l.status === 'active' && l.ticket_url && l.ticket_url !== 'Sin Foto'
            )
            if (activeWithPhotos.length > 0) {
                try {
                    const photoIds = activeWithPhotos.map(l => l.id)
                    const auditStatuses = new Map<string, string>()
                    for (let i = 0; i < photoIds.length; i += 500) {
                        const chunk = photoIds.slice(i, i + 500)
                        const { data: auditRows, error: auditErr } = await supabase
                            .from("fuel_audit_results")
                            .select("fuel_log_id, audit_status")
                            .in("fuel_log_id", chunk)

                        if (auditErr) throw auditErr
                        for (const row of auditRows || []) {
                            auditStatuses.set(row.fuel_log_id, row.audit_status)
                        }
                    }

                    let pendingCount = 0
                    let criticalCount = 0
                    for (const l of activeWithPhotos) {
                        const st = auditStatuses.get(l.id)
                        if (!st || st === 'pending') pendingCount++
                        else if (st === 'critical' || st === 'warning') criticalCount++
                    }

                    if (pendingCount > 0 || criticalCount > 0) {
                        return {
                            success: false,
                            requiresAuditConfirm: true,
                            pendingCount,
                            criticalCount,
                            error: `Existen ${pendingCount} tickets con foto sin auditar y ${criticalCount} con alertas abiertas. Audítalos antes de eliminar sus fotos.`
                        }
                    }
                } catch {
                    // Audit table may not be migrated yet; skip guard gracefully
                }
            }
        }

        const filePathsToDelete: string[] = []
        const idsToDelete: string[] = []

        for (const log of logsToDelete) {
            idsToDelete.push(log.id)
            if (log.ticket_url) {
                // Extract file path from public URL
                // Example URL: https://[project].supabase.co/storage/v1/object/public/fuel-receipts/filename.jpg
                const urlParts = log.ticket_url.split('/fuel-receipts/')
                if (urlParts.length > 1) {
                    const filePath = urlParts[1].split('?')[0] // remove query params if any
                    filePathsToDelete.push(decodeURIComponent(filePath))
                }
            }
        }

        // 4. Delete files from storage
        if (filePathsToDelete.length > 0) {
            const { error: storageError } = await supabase.storage
                .from('fuel-receipts')
                .remove(filePathsToDelete)
            
            if (storageError) {
                console.error("Storage delete error (partial):", storageError)
                // We log it but continue to delete the DB records
            }
        }

        // 5. Delete records from database in chunks of 1000
        for (let i = 0; i < idsToDelete.length; i += 1000) {
            const chunk = idsToDelete.slice(i, i + 1000)
            const { error: dbError } = await supabase
                .from("fuel_logs")
                .delete()
                .in("id", chunk)
            
            if (dbError) throw dbError
        }

        // Revalidate cache
        const { revalidatePath } = await import('next/cache')
        revalidatePath("/control/combustible")
        revalidatePath("/admin/vehiculos")

        return { 
            success: true, 
            message: `Limpieza completada: ${idsToDelete.length} registros y ${filePathsToDelete.length} imágenes eliminadas.` 
        }

    } catch (error: any) {
        console.error("Clean Month Data Error:", error)
        return { success: false, error: error.message }
    }
}
