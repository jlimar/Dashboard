"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { format, startOfMonth, endOfMonth, subMonths, subDays } from "date-fns"
import * as XLSX from "xlsx"
import {
    ArrowLeft,
    ArrowRight,
    CheckCircle2,
    FileSpreadsheet,
    Loader2,
    PenLine,
    RotateCw,
    Search,
    ShieldCheck,
    Upload,
    X,
    ZoomIn,
} from "lucide-react"
import { toast } from "sonner"

import { cn } from "@/lib/utils"
import { CustomDropdown } from "@/components/ui/custom-dropdown"
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog"
import {
    computeAuditSummary,
    computeDailyBreakdown,
    toCaracasDateParts,
    type AuditFinding,
    type AuditStatus,
    type AuditSummary,
    type AuditVehicleInfo,
} from "@/lib/fuel-audit"
import {
    applyAuditCorrectionAction,
    auditUploadedExcelRowsAction,
    getAuditDashboardData,
    resolveAuditStatusAction,
    saveDailyStationTotalAction,
    saveReconciliationAction,
    verifyPhotosBatchAction,
    type ReconciliationRow,
    type UploadedExcelRowInput,
} from "./actions"

type FilterTab = "daily" | "flagged" | "critical" | "warning" | "no_photo" | "resolved" | "all"

function statusLabel(status: AuditStatus): string {
    switch (status) {
        case "critical":
            return "Crítica"
        case "warning":
            return "Advertencia"
        case "passed":
            return "Correcto"
        case "approved":
            return "Aprobado"
        case "corrected":
            return "Corregido"
        case "annulled":
            return "Anulado"
        default:
            return "Pendiente"
    }
}

function statusDotClass(status: AuditStatus): string {
    switch (status) {
        case "critical":
            return "bg-red-600"
        case "warning":
            return "bg-amber-500"
        case "approved":
        case "corrected":
        case "passed":
            return "bg-emerald-600"
        case "annulled":
            return "bg-neutral-300"
        default:
            return "bg-neutral-400"
    }
}

export default function FuelAuditPage() {
    const [loading, setLoading] = useState(true)
    const [authorized, setAuthorized] = useState(true)
    const [migrationReady, setMigrationReady] = useState(true)
    const [vehicles, setVehicles] = useState<AuditVehicleInfo[]>([])
    const [findings, setFindings] = useState<AuditFinding[]>([])
    const [reconciliations, setReconciliations] = useState<ReconciliationRow[]>([])

    // Daily station pump totals (loaded from DB and/or edited inline in browser)
    const [dailyStationMap, setDailyStationMap] = useState<Record<string, { station_liters: number; notes?: string | null }>>({})
    const [dailyInputs, setDailyInputs] = useState<Record<string, string>>({})
    const [savingDay, setSavingDay] = useState<string | null>(null)
    const [focusDateFilter, setFocusDateFilter] = useState<string>("")

    // Filters & invoice reconciliation state
    const [startDate, setStartDate] = useState<string>("")
    const [endDate, setEndDate] = useState<string>("")
    const [selectedVehicle, setSelectedVehicle] = useState<string>("all")
    const [activeTab, setActiveTab] = useState<FilterTab>("flagged")
    const [searchText, setSearchText] = useState<string>("")
    const [invoiceNumber, setInvoiceNumber] = useState<string>("")
    const [invoiceLitersInput, setInvoiceLitersInput] = useState<string>("")
    const [reconNotes, setReconNotes] = useState<string>("")
    const [savingRecon, setSavingRecon] = useState(false)

    // Excel import mode
    const fileInputRef = useRef<HTMLInputElement | null>(null)
    const [excelModeName, setExcelModeName] = useState<string | null>(null)
    const [excelRowsCache, setExcelRowsCache] = useState<UploadedExcelRowInput[]>([])

    // Batch photo EXIF/hash verification progress
    const [batchRunning, setBatchRunning] = useState(false)
    const [batchProgress, setBatchProgress] = useState<string>("")

    // Side-by-side Inspector modal state
    const [selectedFinding, setSelectedFinding] = useState<AuditFinding | null>(null)
    const [imgRotation, setImgRotation] = useState(0)
    const [imgZoomed, setImgZoomed] = useState(false)
    const [singleVerifyRunning, setSingleVerifyRunning] = useState(false)
    const [editLiters, setEditLiters] = useState("")
    const [editTicket, setEditTicket] = useState("")
    const [editMileage, setEditMileage] = useState("")
    const [actionNote, setActionNote] = useState("")
    const [submittingAction, setSubmittingAction] = useState(false)

    async function loadDashboard(overrideStart?: string, overrideEnd?: string, overrideVehicle?: string) {
        setLoading(true)
        try {
            const parsedInvoice = invoiceLitersInput ? Number(invoiceLitersInput) : null
            const res = await getAuditDashboardData({
                startDate: overrideStart !== undefined ? overrideStart || undefined : startDate || undefined,
                endDate: overrideEnd !== undefined ? overrideEnd || undefined : endDate || undefined,
                vehicleId: overrideVehicle !== undefined ? overrideVehicle : selectedVehicle,
                invoiceLiters: parsedInvoice && Number.isFinite(parsedInvoice) ? parsedInvoice : null,
            })

            setAuthorized(res.authorized)
            setMigrationReady(res.migrationReady)
            setVehicles(res.vehicles || [])
            setFindings(res.findings || [])
            setReconciliations(res.reconciliations || [])
            setDailyStationMap(res.dailyStationMap || {})

            const initInputs: Record<string, string> = {}
            for (const [dKey, val] of Object.entries(res.dailyStationMap || {})) {
                initInputs[dKey] = String(val.station_liters)
            }
            setDailyInputs((prev) => ({ ...prev, ...initInputs }))

            if (res.error && res.authorized) {
                toast.error(res.error)
            }
        } catch {
            toast.error("Error cargando datos de auditoría")
        } finally {
            setLoading(false)
        }
    }

    useEffect(() => {
        loadDashboard()
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    const invoiceLitersNum = useMemo(() => {
        if (!invoiceLitersInput.trim()) return null
        const n = Number(invoiceLitersInput)
        return Number.isFinite(n) && n >= 0 ? n : null
    }, [invoiceLitersInput])

    const summary: AuditSummary = useMemo(
        () => computeAuditSummary(findings, invoiceLitersNum),
        [findings, invoiceLitersNum]
    )

    const dailyBreakdown = useMemo(
        () => computeDailyBreakdown(findings, dailyStationMap),
        [findings, dailyStationMap]
    )

    const filteredFindings = useMemo(() => {
        return findings.filter((f) => {
            if (excelModeName && selectedVehicle !== "all" && f.record.vehicle_id !== selectedVehicle) {
                return false
            }

            if (focusDateFilter) {
                const parts = toCaracasDateParts(f.record.fuel_date)
                if (!parts || parts.date !== focusDateFilter) return false
            }

            const q = searchText.trim().toLowerCase()
            if (q) {
                const hay = [
                    f.record.ticket_number,
                    f.record.vehicle?.modelo,
                    f.record.vehicle?.placa,
                    f.record.vehicle?.codigo,
                    f.record.driver_name,
                    ...f.flags.map((fl) => fl.title),
                ]
                    .filter(Boolean)
                    .join(" ")
                    .toLowerCase()
                if (!hay.includes(q)) return false
            }

            switch (activeTab) {
                case "flagged":
                    return f.effectiveStatus === "critical" || f.effectiveStatus === "warning"
                case "critical":
                    return f.effectiveStatus === "critical"
                case "warning":
                    return f.effectiveStatus === "warning"
                case "no_photo":
                    return f.flags.some((fl) => fl.code === "NO_PHOTO" || fl.code === "BROKEN_PHOTO")
                case "resolved":
                    return f.effectiveStatus === "approved" || f.effectiveStatus === "corrected" || f.effectiveStatus === "annulled"
                case "all":
                default:
                    return true
            }
        })
    }, [findings, activeTab, searchText, excelModeName, selectedVehicle, focusDateFilter])

    const vehicleOptions = useMemo(() => {
        const list =
            excelModeName
                ? Array.from(
                      new Map(
                          findings.map((f) => [
                              f.record.vehicle_id,
                              {
                                  value: f.record.vehicle_id,
                                  label: f.record.vehicle?.modelo || f.record.vehicle_id,
                                  description: f.record.vehicle?.placa || undefined,
                              },
                          ])
                      ).values()
                  )
                : vehicles.map((v) => ({
                      value: v.id,
                      label: v.modelo || v.codigo || v.id,
                      description: [v.placa, v.codigo].filter(Boolean).join(" · "),
                  }))

        return [{ value: "all", label: "Toda la flota" }, ...list]
    }, [vehicles, findings, excelModeName])

    function applyDatePreset(preset: "this_month" | "last_month" | "last_30" | "all") {
        setExcelModeName(null)
        setFocusDateFilter("")
        const now = new Date()
        let nextStart = ""
        let nextEnd = ""
        if (preset === "this_month") {
            nextStart = format(startOfMonth(now), "yyyy-MM-dd")
            nextEnd = format(now, "yyyy-MM-dd")
        } else if (preset === "last_month") {
            const prev = subMonths(now, 1)
            nextStart = format(startOfMonth(prev), "yyyy-MM-dd")
            nextEnd = format(endOfMonth(prev), "yyyy-MM-dd")
        } else if (preset === "last_30") {
            nextStart = format(subDays(now, 30), "yyyy-MM-dd")
            nextEnd = format(now, "yyyy-MM-dd")
        }
        setStartDate(nextStart)
        setEndDate(nextEnd)
        loadDashboard(nextStart, nextEnd, selectedVehicle)
    }

    function openInspector(finding: AuditFinding) {
        setSelectedFinding(finding)
        setImgRotation(0)
        setImgZoomed(false)
        setEditLiters(String(finding.record.liters))
        setEditTicket(finding.record.ticket_number || "")
        setEditMileage(String(finding.record.mileage || 0))
        setActionNote(finding.record.resolution_note || "")
    }

    function advanceToNextFinding(currentId: string) {
        const list = filteredFindings.length > 0 ? filteredFindings : findings
        const idx = list.findIndex((f) => f.logId === currentId)
        if (idx >= 0 && idx + 1 < list.length) {
            openInspector(list[idx + 1])
        } else {
            setSelectedFinding(null)
            toast.info("Fin de la lista actual")
        }
    }

    async function handleVerifyPhotosBatch() {
        if (excelModeName) {
            setBatchRunning(true)
            setBatchProgress("Verificando enlaces, SHA-256 y fechas EXIF...")
            try {
                const res = await auditUploadedExcelRowsAction({
                    rows: excelRowsCache,
                    verifyPhotoTelemetry: true,
                    invoiceLiters: invoiceLitersNum,
                })
                if (res.success && res.findings) {
                    setFindings(res.findings)
                    toast.success("Metadatos EXIF y duplicados verificados en Excel")
                } else {
                    toast.error(res.error || "Error verificando Excel")
                }
            } finally {
                setBatchRunning(false)
                setBatchProgress("")
            }
            return
        }

        const candidates = findings
            .filter(
                (f) =>
                    (f.record.status || "active") === "active" &&
                    f.record.ticket_url &&
                    f.record.ticket_url !== "Sin Foto" &&
                    !f.record.image_sha256
            )
            .map((f) => f.logId)

        if (candidates.length === 0) {
            toast.info("Todas las fotos visibles ya tienen verificación SHA-256 y EXIF.")
            return
        }

        setBatchRunning(true)
        let processedTotal = 0
        let brokenTotal = 0

        try {
            const CHUNK = 20
            for (let i = 0; i < candidates.length; i += CHUNK) {
                const slice = candidates.slice(i, i + CHUNK)
                setBatchProgress(`Verificando ${Math.min(i + slice.length, candidates.length)} de ${candidates.length} fotos...`)
                const res = await verifyPhotosBatchAction({ logIds: slice })
                if (!res.success) {
                    toast.error(res.error || "Error verificando lote")
                    break
                }
                processedTotal += res.processed || 0
                brokenTotal += res.brokenCount || 0
            }

            toast.success(
                `Verificación completada: ${processedTotal} fotos analizadas${brokenTotal > 0 ? ` (${brokenTotal} enlaces caídos)` : ""}`
            )
            await loadDashboard()
        } catch {
            toast.error("Error ejecutando verificación por lotes")
        } finally {
            setBatchRunning(false)
            setBatchProgress("")
        }
    }

    async function handleVerifySinglePhoto() {
        if (!selectedFinding || excelModeName) return
        setSingleVerifyRunning(true)
        try {
            const res = await verifyPhotosBatchAction({
                logIds: [selectedFinding.logId],
                forceReverify: true,
            })
            if (res.success && res.findings?.[0]) {
                setSelectedFinding(res.findings[0])
                await loadDashboard()
                toast.success("EXIF y hash actualizados")
            } else {
                toast.error(res.error || "No se pudo verificar la foto")
            }
        } finally {
            setSingleVerifyRunning(false)
        }
    }

    async function handleApplyCorrection(advanceAfter = false) {
        if (!selectedFinding || excelModeName) return
        const nextLiters = Number(editLiters)
        const nextMileage = editMileage.trim() ? Number(editMileage) : undefined
        if (!Number.isFinite(nextLiters) || nextLiters <= 0) {
            toast.error("Indica una cantidad de litros válida")
            return
        }
        if (actionNote.trim().length < 4) {
            toast.error("Agrega una breve nota explicando la corrección")
            return
        }
        setSubmittingAction(true)
        const currentId = selectedFinding.logId
        try {
            const res = await applyAuditCorrectionAction({
                logId: currentId,
                liters: nextLiters,
                ticketNumber: editTicket.trim() || undefined,
                mileage: nextMileage,
                note: actionNote.trim(),
            })
            if (res.success) {
                toast.success("Registro corregido y conciliado")
                await loadDashboard()
                if (advanceAfter) advanceToNextFinding(currentId)
                else setSelectedFinding(null)
            } else {
                toast.error(res.error || "Error aplicando corrección")
            }
        } finally {
            setSubmittingAction(false)
        }
    }

    async function handleResolveStatus(nextStatus: "approved" | "annulled", advanceAfter = false) {
        if (!selectedFinding || excelModeName) return
        if (nextStatus === "annulled" && actionNote.trim().length < 4) {
            toast.error("Indica el motivo de la anulación en la nota")
            return
        }
        setSubmittingAction(true)
        const currentId = selectedFinding.logId
        try {
            const res = await resolveAuditStatusAction({
                logId: currentId,
                auditStatus: nextStatus,
                note: actionNote.trim() || (nextStatus === "approved" ? "Verificado visualmente" : "Anulado por auditoría"),
            })
            if (res.success) {
                toast.success(nextStatus === "approved" ? "Aprobado" : "Ticket anulado")
                await loadDashboard()
                if (advanceAfter) advanceToNextFinding(currentId)
                else setSelectedFinding(null)
            } else {
                toast.error(res.error || "Error guardando resolución")
            }
        } finally {
            setSubmittingAction(false)
        }
    }

    async function handleSaveDailyStation(dateStr: string) {
        const raw = dailyInputs[dateStr]?.trim()
        if (!raw) return
        const val = Number(raw)
        if (!Number.isFinite(val) || val < 0) {
            toast.error("Ingresa un total válido para el día")
            return
        }

        // Update local state immediately so Excel mode & pre-migration work smoothly
        setDailyStationMap((prev) => ({
            ...prev,
            [dateStr]: { station_liters: val },
        }))

        if (excelModeName) {
            toast.success(`Cuadre del ${dateStr} actualizado en vista`)
            return
        }

        setSavingDay(dateStr)
        try {
            const res = await saveDailyStationTotalAction({
                reconcileDate: dateStr,
                stationLiters: val,
            })
            if (res.success) {
                toast.success(`Cierre del ${dateStr} guardado`)
            } else if ((res as any).migrationMissing) {
                toast.info("Aplicado en pantalla (falta migración SQL para guardar en BD)")
            } else {
                toast.error(res.error || "Error guardando cierre del día")
            }
        } finally {
            setSavingDay(null)
        }
    }

    async function handleSaveReconciliation() {
        if (invoiceLitersNum === null) {
            toast.error("Ingresa los litros totales según factura de la estación")
            return
        }
        setSavingRecon(true)
        try {
            const todayStr = format(new Date(), "yyyy-MM-dd")
            const res = await saveReconciliationAction({
                periodStart: startDate || todayStr,
                periodEnd: endDate || todayStr,
                invoiceNumber: invoiceNumber || undefined,
                invoiceLiters: invoiceLitersNum,
                systemLiters: summary.totalActiveLiters,
                notes: reconNotes || undefined,
            })
            if (res.success) {
                toast.success("Conciliación guardada")
                setReconNotes("")
                await loadDashboard()
            } else {
                toast.error(res.error || "Error guardando conciliación")
            }
        } finally {
            setSavingRecon(false)
        }
    }

    async function handleExcelFileChange(e: React.ChangeEvent<HTMLInputElement>) {
        const file = e.target.files?.[0]
        if (!file) return
        e.target.value = ""

        setLoading(true)
        setFocusDateFilter("")
        try {
            const ab = await file.arrayBuffer()
            const wb = XLSX.read(ab, { type: "array" })
            const sheetName = wb.SheetNames[0]
            const sheet = wb.Sheets[sheetName]
            if (!sheet || !sheet["!ref"]) {
                toast.error("El archivo Excel está vacío")
                setLoading(false)
                return
            }

            const range = XLSX.utils.decode_range(sheet["!ref"])
            const headerMap = new Map<string, number>()
            for (let c = range.s.c; c <= range.e.c; c++) {
                const cell = sheet[XLSX.utils.encode_cell({ r: range.s.r, c })]
                if (cell?.v !== undefined) {
                    headerMap.set(String(cell.v).trim().toLowerCase(), c)
                }
            }

            const findCol = (candidates: string[]) => {
                for (const key of candidates) {
                    if (headerMap.has(key)) return headerMap.get(key)!
                }
                for (const [k, idx] of headerMap.entries()) {
                    if (candidates.some((cand) => k.includes(cand))) return idx
                }
                return -1
            }

            const colFecha = findCol(["fecha"])
            const colHora = findCol(["hora"])
            const colTicket = findCol(["ticket"])
            const colVeh = findCol(["vehículo", "vehiculo"])
            const colPlaca = findCol(["placa"])
            const colCond = findCol(["conductor"])
            const colLitros = findCol(["litros"])
            const colKm = findCol(["kilometraje", "km"])
            const colSup = findCol(["registrado", "supervisor"])
            const colEstado = findCol(["estado", "status"])
            const colNotas = findCol(["notas", "observ"])
            const colFoto = findCol(["evidencia", "foto", "url", "enlace"])

            if (colLitros === -1 || colTicket === -1) {
                toast.error("No se encontraron columnas esperadas (Ticket, Litros) en el Excel")
                setLoading(false)
                return
            }

            let detectedInvoiceLiters: number | null = null
            const parsedRows: UploadedExcelRowInput[] = []
            for (let r = range.s.r + 1; r <= range.e.r; r++) {
                const cellVal = (c: number) => {
                    if (c < 0) return ""
                    const cell = sheet[XLSX.utils.encode_cell({ r, c })]
                    return cell?.w ?? cell?.v ?? ""
                }

                const litros = Number(sheet[XLSX.utils.encode_cell({ r, c: colLitros })]?.v ?? 0)
                const ticket = String(cellVal(colTicket)).trim()
                const condLabel = String(cellVal(colCond)).trim().toUpperCase()

                if (!ticket) {
                    if (condLabel === "FACTURA" && Number.isFinite(litros) && litros > 0) {
                        detectedInvoiceLiters = litros
                    }
                    continue
                }

                let ticketUrl = ""
                if (colFoto >= 0) {
                    const fotoCell = sheet[XLSX.utils.encode_cell({ r, c: colFoto })]
                    if (fotoCell?.l?.Target) {
                        ticketUrl = String(fotoCell.l.Target)
                    } else if (fotoCell?.v && String(fotoCell.v).trim().startsWith("http")) {
                        ticketUrl = String(fotoCell.v).trim()
                    }
                }

                parsedRows.push({
                    rowIndex: r + 1,
                    fecha: String(cellVal(colFecha)),
                    hora: String(cellVal(colHora)),
                    ticket,
                    vehiculo: String(cellVal(colVeh)),
                    placa: String(cellVal(colPlaca)),
                    conductor: String(cellVal(colCond)),
                    litros: Number.isFinite(litros) ? litros : 0,
                    kilometraje: Number(sheet[XLSX.utils.encode_cell({ r, c: colKm })]?.v ?? 0) || 0,
                    supervisor: String(cellVal(colSup)),
                    estado: String(cellVal(colEstado)),
                    notas: String(cellVal(colNotas)),
                    ticketUrl,
                })
            }

            if (detectedInvoiceLiters !== null && !invoiceLitersInput.trim()) {
                setInvoiceLitersInput(String(detectedInvoiceLiters))
            }

            const res = await auditUploadedExcelRowsAction({
                rows: parsedRows,
                verifyPhotoTelemetry: false,
                invoiceLiters: detectedInvoiceLiters ?? invoiceLitersNum,
            })

            if (res.success && res.findings) {
                setExcelModeName(file.name)
                setExcelRowsCache(parsedRows)
                setFindings(res.findings)
                setActiveTab("flagged")
                toast.success(`Excel auditado: ${parsedRows.length} registros`)
            } else {
                toast.error(res.error || "Error procesando archivo")
            }
        } catch (err) {
            console.error(err)
            toast.error("No se pudo leer el archivo .xlsx")
        } finally {
            setLoading(false)
        }
    }

    function exportAuditReport() {
        if (findings.length === 0) {
            toast.error("No hay registros cargados para exportar")
            return
        }

        const rows = filteredFindings.map((f) => {
            const parts = toCaracasDateParts(f.record.fuel_date)
            return {
                Estado: statusLabel(f.effectiveStatus),
                Fecha: parts ? `${parts.date} ${parts.time}` : f.record.fuel_date,
                Ticket: f.record.ticket_number,
                Vehículo: f.record.vehicle?.modelo || "",
                Placa: f.record.vehicle?.placa || "",
                Conductor: f.record.driver_name,
                Litros: f.record.liters,
                Kilometraje: f.record.mileage,
                "Recorrido (km)": f.deltaKm ?? "",
                "Rendimiento (km/L)": f.kmPerLiter !== null ? Number(f.kmPerLiter.toFixed(2)) : "",
                Alertas: f.flags.map((fl) => `${fl.title}: ${fl.detail}`).join(" | "),
                EXIF: f.record.exif_taken_at || "",
                Hash: f.record.image_sha256 ? f.record.image_sha256.slice(0, 12) : "",
                Nota: f.record.resolution_note || f.record.notes || "",
                Foto: f.record.ticket_url || "Sin Foto",
            }
        })

        const dailyRows = dailyBreakdown.map((d) => ({
            Fecha: d.date,
            Cargas: d.activeCount,
            "Litros Sistema": d.systemLiters,
            "Litros Estación": d.stationLiters ?? "",
            Diferencia: d.differenceLiters ?? "",
            Críticas: d.criticalCount,
            Advertencias: d.warningCount,
            "Sin Foto": d.noPhotoCount,
        }))

        const wb = XLSX.utils.book_new()
        XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), "Tickets")
        XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(dailyRows), "Cuadre Diario")
        XLSX.writeFile(wb, `auditoria_combustible_${format(new Date(), "yyyy-MM-dd")}.xlsx`)
        toast.success("Reporte exportado con pestaña de cuadre diario")
    }

    if (!authorized) {
        return (
            <main className="min-h-screen bg-white flex flex-col items-center justify-center px-4 text-neutral-900">
                <p className="text-sm text-neutral-500">No tienes permisos para acceder a la auditoría de combustible.</p>
                <Link href="/control/combustible" className="mt-4 text-xs font-medium text-neutral-900 underline underline-offset-4">
                    Volver a combustible
                </Link>
            </main>
        )
    }

    return (
        <main className="min-h-screen bg-white pb-24 font-sans text-neutral-900">
            {/* Header */}
            <header className="sticky top-0 z-30 bg-white/95 backdrop-blur-xs border-b border-neutral-100 px-4 py-4">
                <div className="max-w-6xl mx-auto flex flex-wrap items-center justify-between gap-4">
                    <div className="flex items-center gap-4">
                        <Link
                            href="/control/combustible"
                            className="inline-flex items-center gap-1.5 text-xs text-neutral-400 hover:text-neutral-900 transition-colors"
                        >
                            <ArrowLeft className="w-3.5 h-3.5" strokeWidth={1.25} />
                            Combustible
                        </Link>
                        <div className="h-4 w-px bg-neutral-200" />
                        <div>
                            <h1 className="text-xl font-light text-neutral-900 leading-none tracking-tight">
                                Auditoría y conciliación
                            </h1>
                            <p className="text-xs text-neutral-500 mt-1">
                                {excelModeName
                                    ? `Modo archivo: ${excelModeName}`
                                    : "Cuadre diario contra estación, verificación EXIF/SHA-256 y reglas de consumo"}
                            </p>
                        </div>
                    </div>

                    <div className="flex items-center gap-5">
                        <input
                            ref={fileInputRef}
                            type="file"
                            accept=".xlsx,.xls"
                            className="hidden"
                            onChange={handleExcelFileChange}
                        />
                        {excelModeName ? (
                            <button
                                type="button"
                                onClick={() => {
                                    setExcelModeName(null)
                                    setExcelRowsCache([])
                                    setFocusDateFilter("")
                                    loadDashboard()
                                }}
                                className="text-xs text-neutral-500 hover:text-neutral-900 transition-colors active:scale-[0.985]"
                            >
                                Volver a base de datos
                            </button>
                        ) : (
                            <button
                                type="button"
                                onClick={() => fileInputRef.current?.click()}
                                className="inline-flex items-center gap-1.5 text-xs text-neutral-600 hover:text-neutral-900 transition-colors active:scale-[0.985]"
                            >
                                <Upload className="w-3.5 h-3.5 text-neutral-400" strokeWidth={1.25} />
                                Auditar Excel
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={exportAuditReport}
                            className="inline-flex items-center gap-1.5 text-xs text-neutral-600 hover:text-neutral-900 transition-colors active:scale-[0.985]"
                        >
                            <FileSpreadsheet className="w-3.5 h-3.5 text-neutral-400" strokeWidth={1.25} />
                            Exportar reporte
                        </button>
                    </div>
                </div>
            </header>

            <div className="max-w-6xl mx-auto px-4 mt-8 space-y-8">
                {/* Optional SQL migration notice */}
                {!migrationReady && (
                    <div className="pb-4 border-b border-neutral-100 text-xs text-neutral-500 flex items-center gap-2">
                        <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" />
                        <span>
                            <strong className="font-medium text-neutral-900">Migración SQL pendiente:</strong> ejecuta{" "}
                            <code className="font-mono text-neutral-800">supabase/migrations/20261130_fuel_audit_system.sql</code> en Supabase para persistir cierres diarios, facturas e historial de revisiones.
                        </span>
                    </div>
                )}

                {/* Period & Invoice Controls */}
                {!excelModeName && (
                    <section className="pb-6 border-b border-neutral-100 space-y-5">
                        <div className="flex flex-wrap items-center justify-between gap-4">
                            <div className="flex flex-wrap items-center gap-4 text-xs">
                                <button
                                    type="button"
                                    onClick={() => applyDatePreset("this_month")}
                                    className="text-neutral-500 hover:text-neutral-900 transition-colors active:scale-[0.985]"
                                >
                                    Este mes
                                </button>
                                <button
                                    type="button"
                                    onClick={() => applyDatePreset("last_month")}
                                    className="text-neutral-500 hover:text-neutral-900 transition-colors active:scale-[0.985]"
                                >
                                    Mes anterior
                                </button>
                                <button
                                    type="button"
                                    onClick={() => applyDatePreset("last_30")}
                                    className="text-neutral-500 hover:text-neutral-900 transition-colors active:scale-[0.985]"
                                >
                                    Últimos 30 días
                                </button>
                                <button
                                    type="button"
                                    onClick={() => applyDatePreset("all")}
                                    className="text-neutral-500 hover:text-neutral-900 transition-colors active:scale-[0.985]"
                                >
                                    Todo
                                </button>
                            </div>

                            <button
                                type="button"
                                onClick={handleVerifyPhotosBatch}
                                disabled={batchRunning || loading}
                                className="inline-flex items-center gap-1.5 text-xs font-medium text-neutral-900 hover:text-neutral-600 transition-colors disabled:opacity-40 active:scale-[0.985]"
                            >
                                {batchRunning ? (
                                    <>
                                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                        {batchProgress || "Verificando..."}
                                    </>
                                ) : (
                                    <>
                                        <ShieldCheck className="w-3.5 h-3.5" strokeWidth={1.25} />
                                        Verificar fotos (EXIF y Hash)
                                    </>
                                )}
                            </button>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-6 items-end">
                            <div className="space-y-1">
                                <label className="text-xs text-neutral-500">Desde</label>
                                <input
                                    type="date"
                                    value={startDate}
                                    onChange={(e) => {
                                        setStartDate(e.target.value)
                                        loadDashboard(e.target.value, endDate, selectedVehicle)
                                    }}
                                    className="w-full bg-transparent border-b border-neutral-200 focus:border-neutral-900 py-1.5 text-sm font-mono text-neutral-900 outline-none transition-colors"
                                />
                            </div>
                            <div className="space-y-1">
                                <label className="text-xs text-neutral-500">Hasta</label>
                                <input
                                    type="date"
                                    value={endDate}
                                    onChange={(e) => {
                                        setEndDate(e.target.value)
                                        loadDashboard(startDate, e.target.value, selectedVehicle)
                                    }}
                                    className="w-full bg-transparent border-b border-neutral-200 focus:border-neutral-900 py-1.5 text-sm font-mono text-neutral-900 outline-none transition-colors"
                                />
                            </div>
                            <div className="space-y-1">
                                <label className="text-xs text-neutral-500">N° factura estación</label>
                                <input
                                    type="text"
                                    value={invoiceNumber}
                                    onChange={(e) => setInvoiceNumber(e.target.value)}
                                    placeholder="Ej. FAC-00412"
                                    className="w-full bg-transparent border-b border-neutral-200 focus:border-neutral-900 py-1.5 text-sm font-mono text-neutral-900 outline-none transition-colors"
                                />
                            </div>
                            <div className="space-y-1">
                                <label className="text-xs text-neutral-500">Litros facturados</label>
                                <input
                                    type="number"
                                    step="0.01"
                                    value={invoiceLitersInput}
                                    onChange={(e) => setInvoiceLitersInput(e.target.value)}
                                    placeholder="Ej. 6627"
                                    className="w-full bg-transparent border-b border-neutral-200 focus:border-neutral-900 py-1.5 text-sm font-mono tabular-nums text-neutral-900 outline-none transition-colors"
                                />
                            </div>
                            <div className="flex items-center justify-end pb-1.5">
                                <button
                                    type="button"
                                    onClick={handleSaveReconciliation}
                                    disabled={savingRecon || invoiceLitersNum === null}
                                    className="text-xs font-medium text-neutral-900 underline underline-offset-4 hover:text-neutral-600 transition-colors disabled:opacity-40 active:scale-[0.985]"
                                >
                                    {savingRecon ? "Guardando..." : "Registrar conciliación"}
                                </button>
                            </div>
                        </div>
                    </section>
                )}

                {excelModeName && (
                    <section className="pb-6 border-b border-neutral-100 flex flex-wrap items-end justify-between gap-6">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 w-full max-w-md">
                            <div className="space-y-1">
                                <label className="text-xs text-neutral-500">Litros facturados (comparar Excel)</label>
                                <input
                                    type="number"
                                    step="0.01"
                                    value={invoiceLitersInput}
                                    onChange={(e) => setInvoiceLitersInput(e.target.value)}
                                    placeholder="Ej. 6627"
                                    className="w-full bg-transparent border-b border-neutral-200 focus:border-neutral-900 py-1.5 text-sm font-mono tabular-nums text-neutral-900 outline-none transition-colors"
                                />
                            </div>
                        </div>
                        <button
                            type="button"
                            onClick={handleVerifyPhotosBatch}
                            disabled={batchRunning || loading}
                            className="inline-flex items-center gap-1.5 text-xs font-medium text-neutral-900 hover:text-neutral-600 transition-colors disabled:opacity-40 active:scale-[0.985]"
                        >
                            {batchRunning ? (
                                <>
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    {batchProgress}
                                </>
                            ) : (
                                <>
                                    <ShieldCheck className="w-3.5 h-3.5" strokeWidth={1.25} />
                                    Verificar fotos del Excel (EXIF y Hash)
                                </>
                            )}
                        </button>
                    </section>
                )}

                {/* Open Canvas Summary Strip */}
                <section className="grid grid-cols-2 md:grid-cols-4 gap-8 pb-6 border-b border-neutral-100">
                    <div className="flex flex-col">
                        <span className="text-xs text-neutral-500">Litros sistema (activos)</span>
                        <span className="text-2xl font-light tracking-tight text-neutral-900 mt-1 font-mono tabular-nums">
                            {summary.totalActiveLiters.toLocaleString("en-US", { maximumFractionDigits: 2 })} L
                        </span>
                        <span className="text-xs text-neutral-400 mt-1 tabular-nums">
                            {summary.activeRecords} cargas activas · {summary.noPhotoCount} sin foto
                        </span>
                    </div>

                    <div className="flex flex-col">
                        <span className="text-xs text-neutral-500">Diferencia vs factura</span>
                        <span
                            className={cn(
                                "text-2xl font-light tracking-tight mt-1 font-mono tabular-nums",
                                summary.invoiceDifference === null
                                    ? "text-neutral-400"
                                    : Math.abs(summary.invoiceDifference) < 0.01
                                    ? "text-emerald-700"
                                    : "text-red-600"
                            )}
                        >
                            {summary.invoiceDifference === null
                                ? "—"
                                : `${summary.invoiceDifference > 0 ? "+" : ""}${summary.invoiceDifference.toLocaleString("en-US", {
                                      maximumFractionDigits: 2,
                                  })} L`}
                        </span>
                        <span className="text-xs text-neutral-400 mt-1">
                            {summary.invoiceLiters !== null ? `Factura: ${summary.invoiceLiters} L` : "Ingresa litros facturados"}
                        </span>
                    </div>

                    <div className="flex flex-col">
                        <span className="text-xs text-neutral-500">Fotos verificadas (EXIF/Hash)</span>
                        <span className="text-2xl font-light tracking-tight text-neutral-900 mt-1 font-mono tabular-nums">
                            {summary.verifiedPhotosCount} / {summary.activeRecords - summary.noPhotoCount}
                        </span>
                        <span className="text-xs text-neutral-400 mt-1 tabular-nums">
                            {summary.estimatedExcessLiters > 0
                                ? `+${summary.estimatedExcessLiters} L estimados en alertas`
                                : "Sin diferencias calculadas"}
                        </span>
                    </div>

                    <div className="flex flex-col">
                        <span className="text-xs text-neutral-500">Estado de alertas</span>
                        <span className="text-2xl font-light tracking-tight text-neutral-900 mt-1 font-mono tabular-nums">
                            {summary.criticalCount} críticas
                        </span>
                        <span className="text-xs text-neutral-400 mt-1 tabular-nums">
                            {summary.warningCount} advertencias · {summary.resolvedCount} resueltas
                        </span>
                    </div>
                </section>

                {/* Filter Bar */}
                <section className="flex flex-wrap items-center justify-between gap-4 pb-3 border-b border-neutral-100">
                    <div className="flex flex-wrap items-center gap-5">
                        {(
                            [
                                { id: "daily", label: "Por día vs Estación" },
                                { id: "flagged", label: "Por revisar" },
                                { id: "critical", label: "Críticas" },
                                { id: "warning", label: "Advertencias" },
                                { id: "no_photo", label: "Sin foto" },
                                { id: "resolved", label: "Resueltas" },
                                { id: "all", label: "Todas" },
                            ] as { id: FilterTab; label: string }[]
                        ).map((tab) => (
                            <button
                                key={tab.id}
                                type="button"
                                onClick={() => setActiveTab(tab.id)}
                                className={cn(
                                    "pb-1.5 text-xs transition-colors border-b-2 -mb-[13px]",
                                    activeTab === tab.id
                                        ? "border-neutral-900 text-neutral-900 font-medium"
                                        : "border-transparent text-neutral-400 hover:text-neutral-900"
                                )}
                            >
                                {tab.label}
                            </button>
                        ))}
                    </div>

                    {activeTab !== "daily" && (
                        <div className="flex flex-wrap items-center gap-4">
                            {focusDateFilter && (
                                <button
                                    type="button"
                                    onClick={() => setFocusDateFilter("")}
                                    className="inline-flex items-center gap-1 text-xs font-mono text-neutral-900 border-b border-neutral-300 pb-0.5 hover:text-red-600 transition-colors"
                                >
                                    <span>Día {focusDateFilter}</span>
                                    <X className="w-3 h-3" strokeWidth={1.5} />
                                </button>
                            )}

                            <div className="relative flex items-center">
                                <Search className="w-3.5 h-3.5 text-neutral-400 mr-1.5" strokeWidth={1.25} />
                                <input
                                    type="text"
                                    value={searchText}
                                    onChange={(e) => setSearchText(e.target.value)}
                                    placeholder="Buscar ticket, placa o alerta"
                                    className="w-48 bg-transparent border-b border-neutral-200 focus:border-neutral-900 py-1 text-xs text-neutral-900 outline-none transition-colors"
                                />
                            </div>

                            <div className="w-52">
                                <CustomDropdown
                                    value={selectedVehicle}
                                    onChange={(val) => {
                                        setSelectedVehicle(val)
                                        if (!excelModeName) {
                                            loadDashboard(startDate, endDate, val)
                                        }
                                    }}
                                    options={vehicleOptions}
                                    searchable
                                    placeholder="Toda la flota"
                                    searchPlaceholder="Buscar unidad..."
                                />
                            </div>
                        </div>
                    )}
                </section>

                {/* DAILY STATION RECONCILIATION VIEW OR TICKETS LIST */}
                {activeTab === "daily" ? (
                    <section className="space-y-4">
                        <p className="text-xs text-neutral-500">
                            Ingresa los litros totales despachados según la estación en cada fecha. Si un día no cuadra (por ejemplo +8 L), abre los tickets de ese día para revisar las fotos al instante.
                        </p>

                        {loading ? (
                            <div className="py-12 flex items-center justify-center gap-2 text-xs text-neutral-400">
                                <Loader2 className="w-4 h-4 animate-spin" />
                                <span>Agrupando consumos por día...</span>
                            </div>
                        ) : dailyBreakdown.length === 0 ? (
                            <p className="py-12 text-center text-xs text-neutral-400">
                                No hay cargas activas en el período seleccionado.
                            </p>
                        ) : (
                            <div className="divide-y divide-neutral-100">
                                {dailyBreakdown.map((day) => {
                                    const currentInput = dailyInputs[day.date] ?? (day.stationLiters !== null ? String(day.stationLiters) : "")
                                    const parsedInput = currentInput.trim() ? Number(currentInput) : null
                                    const liveDiff =
                                        parsedInput !== null && Number.isFinite(parsedInput)
                                            ? Number((day.systemLiters - parsedInput).toFixed(2))
                                            : day.differenceLiters

                                    return (
                                        <div
                                            key={day.date}
                                            className="py-3.5 grid grid-cols-1 md:grid-cols-12 items-center gap-4 text-xs"
                                        >
                                            <div className="md:col-span-3 flex items-center gap-3">
                                                <span
                                                    className={cn(
                                                        "w-1.5 h-1.5 rounded-full shrink-0",
                                                        liveDiff === null
                                                            ? day.criticalCount > 0
                                                                ? "bg-red-600"
                                                                : "bg-neutral-300"
                                                            : Math.abs(liveDiff) < 0.01
                                                            ? "bg-emerald-600"
                                                            : "bg-red-600"
                                                    )}
                                                />
                                                <div>
                                                    <p className="font-mono font-medium text-neutral-900 text-sm">{day.date}</p>
                                                    <p className="text-neutral-400 tabular-nums">
                                                        {day.activeCount} cargas
                                                        {day.criticalCount > 0 ? ` · ${day.criticalCount} críticas` : ""}
                                                        {day.noPhotoCount > 0 ? ` · ${day.noPhotoCount} sin foto` : ""}
                                                    </p>
                                                </div>
                                            </div>

                                            <div className="md:col-span-2 font-mono tabular-nums">
                                                <span className="text-neutral-400 block">Sistema</span>
                                                <span className="text-sm text-neutral-900">{day.systemLiters} L</span>
                                            </div>

                                            <div className="md:col-span-3 flex items-end gap-3">
                                                <div className="space-y-0.5 flex-1 max-w-[140px]">
                                                    <span className="text-neutral-400 block">Estación (L)</span>
                                                    <input
                                                        type="number"
                                                        step="0.01"
                                                        value={currentInput}
                                                        placeholder="Ej. 380"
                                                        onChange={(e) =>
                                                            setDailyInputs((prev) => ({
                                                                ...prev,
                                                                [day.date]: e.target.value,
                                                            }))
                                                        }
                                                        onKeyDown={(e) => {
                                                            if (e.key === "Enter") handleSaveDailyStation(day.date)
                                                        }}
                                                        className="w-full bg-transparent border-b border-neutral-200 focus:border-neutral-900 py-1 text-sm font-mono tabular-nums text-neutral-900 outline-none"
                                                    />
                                                </div>
                                                <button
                                                    type="button"
                                                    disabled={savingDay === day.date || !currentInput.trim()}
                                                    onClick={() => handleSaveDailyStation(day.date)}
                                                    className="text-xs font-medium text-neutral-900 underline underline-offset-4 hover:text-neutral-600 disabled:opacity-40 pb-1 active:scale-[0.985]"
                                                >
                                                    {savingDay === day.date ? "..." : "Guardar"}
                                                </button>
                                            </div>

                                            <div className="md:col-span-2 font-mono tabular-nums">
                                                <span className="text-neutral-400 block">Diferencia</span>
                                                {liveDiff === null ? (
                                                    <span className="text-sm text-neutral-400">—</span>
                                                ) : Math.abs(liveDiff) < 0.01 ? (
                                                    <span className="text-sm text-emerald-700 font-medium">Cuadrado (0 L)</span>
                                                ) : (
                                                    <span className="text-sm text-red-600 font-medium">
                                                        {liveDiff > 0 ? `+${liveDiff}` : liveDiff} L
                                                    </span>
                                                )}
                                            </div>

                                            <div className="md:col-span-2 flex justify-end">
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        setFocusDateFilter(day.date)
                                                        setActiveTab("all")
                                                    }}
                                                    className="inline-flex items-center gap-1 text-xs font-medium text-neutral-900 hover:text-neutral-600 transition-colors active:scale-[0.985]"
                                                >
                                                    Ver tickets del día
                                                    <ArrowRight className="w-3 h-3" strokeWidth={1.25} />
                                                </button>
                                            </div>
                                        </div>
                                    )
                                })}
                            </div>
                        )}
                    </section>
                ) : (
                    <section>
                        {loading ? (
                            <div className="py-16 flex flex-col items-center justify-center gap-2 text-xs text-neutral-400">
                                <Loader2 className="w-4 h-4 animate-spin" />
                                <span>Analizando registros y reglas...</span>
                            </div>
                        ) : filteredFindings.length === 0 ? (
                            <div className="py-16 text-center space-y-1">
                                <p className="text-sm text-neutral-700">No hay registros en este filtro.</p>
                                <p className="text-xs text-neutral-400">
                                    Cambia de pestaña o limpia el filtro del día para ver más comprobantes.
                                </p>
                            </div>
                        ) : (
                            <div className="divide-y divide-neutral-100">
                                {filteredFindings.map((finding) => {
                                    const parts = toCaracasDateParts(finding.record.fuel_date)

                                    return (
                                        <div
                                            key={finding.logId}
                                            className="py-4 flex flex-col md:flex-row md:items-center justify-between gap-4 hover:bg-neutral-50/60 transition-colors px-2 -mx-2"
                                        >
                                            <div className="space-y-1.5 min-w-0 flex-1">
                                                <div className="flex flex-wrap items-center gap-2.5">
                                                    <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", statusDotClass(finding.effectiveStatus))} />
                                                    <span className="text-xs font-medium text-neutral-900">
                                                        {statusLabel(finding.effectiveStatus)}
                                                    </span>
                                                    <span className="text-xs font-mono tabular-nums text-neutral-900">
                                                        Ticket #{finding.record.ticket_number}
                                                    </span>
                                                    <span className="text-xs text-neutral-400">·</span>
                                                    <span className="text-sm text-neutral-800 truncate">
                                                        {finding.record.vehicle?.modelo || "Unidad"}
                                                    </span>
                                                    {finding.record.vehicle?.placa && (
                                                        <span className="text-xs font-mono text-neutral-400">
                                                            {finding.record.vehicle.placa}
                                                        </span>
                                                    )}
                                                    <span className="text-xs text-neutral-400">·</span>
                                                    <span className="text-xs font-mono tabular-nums text-neutral-500">
                                                        {parts ? `${parts.date} ${parts.time}` : finding.record.fuel_date}
                                                    </span>
                                                </div>

                                                {finding.flags.length > 0 ? (
                                                    <div className="pl-4 space-y-1">
                                                        {finding.flags.map((fl, i) => (
                                                            <p key={`${fl.code}-${i}`} className="text-xs leading-relaxed">
                                                                <span
                                                                    className={cn(
                                                                        "font-medium",
                                                                        fl.severity === "critical" ? "text-red-600" : "text-neutral-800"
                                                                    )}
                                                                >
                                                                    {fl.title}:
                                                                </span>{" "}
                                                                <span className="text-neutral-500">{fl.detail}</span>
                                                            </p>
                                                        ))}
                                                    </div>
                                                ) : (
                                                    <p className="pl-4 text-xs text-neutral-400">
                                                        Sin anomalías detectadas · {finding.record.driver_name}
                                                    </p>
                                                )}

                                                {finding.record.resolution_note && (
                                                    <p className="pl-4 text-xs text-neutral-500">
                                                        Resolución: {finding.record.resolution_note}
                                                    </p>
                                                )}
                                            </div>

                                            <div className="flex items-center justify-between md:justify-end gap-6 pl-4 md:pl-0 shrink-0">
                                                <div className="text-right font-mono tabular-nums">
                                                    <div className="text-sm text-neutral-900">
                                                        {finding.record.liters} L
                                                    </div>
                                                    <div className="text-[11px] text-neutral-400">
                                                        {finding.record.mileage.toLocaleString()} km
                                                        {finding.deltaKm !== null ? ` (+${finding.deltaKm} km` : ""}
                                                        {finding.kmPerLiter !== null ? ` · ${finding.kmPerLiter.toFixed(1)} km/L)` : finding.deltaKm !== null ? ")" : ""}
                                                    </div>
                                                </div>

                                                <button
                                                    type="button"
                                                    onClick={() => openInspector(finding)}
                                                    className="inline-flex items-center gap-1.5 text-xs font-medium text-neutral-900 underline underline-offset-4 hover:text-neutral-600 transition-colors active:scale-[0.985]"
                                                >
                                                    Inspeccionar
                                                </button>
                                            </div>
                                        </div>
                                    )
                                })}
                            </div>
                        )}
                    </section>
                )}

                {/* Saved Reconciliations History */}
                {!excelModeName && reconciliations.length > 0 && (
                    <section className="pt-6 border-t border-neutral-100 space-y-3">
                        <h2 className="text-sm font-medium text-neutral-900">Historial de conciliaciones mensuales</h2>
                        <div className="divide-y divide-neutral-100">
                            {reconciliations.map((rec) => (
                                <div key={rec.id} className="py-3 flex flex-wrap items-center justify-between gap-4 text-xs">
                                    <div className="space-x-2">
                                        <span className="font-mono text-neutral-900">
                                            {rec.period_start} → {rec.period_end}
                                        </span>
                                        {rec.invoice_number && <span className="text-neutral-500">· {rec.invoice_number}</span>}
                                        {rec.notes && <span className="text-neutral-400">· {rec.notes}</span>}
                                    </div>
                                    <div className="flex items-center gap-4 font-mono tabular-nums">
                                        <span className="text-neutral-500">Sistema: {rec.system_liters} L</span>
                                        <span className="text-neutral-500">Factura: {rec.invoice_liters} L</span>
                                        <span className={Math.abs(rec.difference_liters) < 0.01 ? "text-emerald-700" : "text-red-600"}>
                                            Dif: {rec.difference_liters > 0 ? `+${rec.difference_liters}` : rec.difference_liters} L
                                        </span>
                                    </div>
                                </div>
                            ))}
                        </div>
                    </section>
                )}
            </div>

            {/* Side-by-Side Visual Auditor Modal */}
            <Dialog open={Boolean(selectedFinding)} onOpenChange={(open) => !open && setSelectedFinding(null)}>
                <DialogContent className="max-w-4xl bg-white border border-neutral-200/80 shadow-sm p-6 max-h-[90vh] overflow-y-auto">
                    {selectedFinding && (
                        <>
                            <DialogHeader className="text-left pb-4 border-b border-neutral-100">
                                <div className="flex items-start justify-between gap-4 pr-6">
                                    <div>
                                        <DialogTitle className="text-base font-medium text-neutral-900 flex items-center gap-2">
                                            <span className={cn("w-2 h-2 rounded-full", statusDotClass(selectedFinding.effectiveStatus))} />
                                            <span>
                                                Ticket #{selectedFinding.record.ticket_number} · {selectedFinding.record.vehicle?.modelo || "Unidad"}
                                            </span>
                                            {selectedFinding.record.vehicle?.placa && (
                                                <span className="text-xs font-mono font-normal text-neutral-500">
                                                    ({selectedFinding.record.vehicle.placa})
                                                </span>
                                            )}
                                        </DialogTitle>
                                        <DialogDescription className="text-xs text-neutral-500 mt-1">
                                            Compara visualmente el comprobante físico con los valores digitados en el sistema.
                                        </DialogDescription>
                                    </div>

                                    <button
                                        type="button"
                                        onClick={() => advanceToNextFinding(selectedFinding.logId)}
                                        className="shrink-0 inline-flex items-center gap-1 text-xs text-neutral-600 hover:text-neutral-900 transition-colors active:scale-[0.985]"
                                    >
                                        Siguiente
                                        <ArrowRight className="w-3.5 h-3.5" strokeWidth={1.25} />
                                    </button>
                                </div>
                            </DialogHeader>

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-8 pt-4">
                                {/* Left: Receipt Photo + Orientation/Zoom */}
                                <div className="space-y-3">
                                    {selectedFinding.record.ticket_url && selectedFinding.record.ticket_url !== "Sin Foto" ? (
                                        <>
                                            <div className="flex items-center justify-between text-xs text-neutral-500">
                                                <div className="flex items-center gap-4">
                                                    <button
                                                        type="button"
                                                        onClick={() => setImgRotation((r) => (r + 90) % 360)}
                                                        className="inline-flex items-center gap-1 hover:text-neutral-900 transition-colors"
                                                    >
                                                        <RotateCw className="w-3.5 h-3.5" strokeWidth={1.25} />
                                                        Rotar ({imgRotation}°)
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={() => setImgZoomed((z) => !z)}
                                                        className="inline-flex items-center gap-1 hover:text-neutral-900 transition-colors"
                                                    >
                                                        <ZoomIn className="w-3.5 h-3.5" strokeWidth={1.25} />
                                                        {imgZoomed ? "Ajustar" : "Acercar"}
                                                    </button>
                                                </div>
                                                {!excelModeName && (
                                                    <button
                                                        type="button"
                                                        onClick={handleVerifySinglePhoto}
                                                        disabled={singleVerifyRunning}
                                                        className="inline-flex items-center gap-1 font-medium text-neutral-900 hover:text-neutral-600 transition-colors disabled:opacity-40"
                                                    >
                                                        {singleVerifyRunning ? (
                                                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                                        ) : (
                                                            <ShieldCheck className="w-3.5 h-3.5" strokeWidth={1.25} />
                                                        )}
                                                        Verificar EXIF/Hash
                                                    </button>
                                                )}
                                            </div>

                                            <div className="w-full h-80 bg-neutral-50 overflow-auto flex items-center justify-center border border-neutral-100">
                                                <img
                                                    src={selectedFinding.record.ticket_url}
                                                    alt={`Ticket ${selectedFinding.record.ticket_number}`}
                                                    style={{
                                                        transform: `rotate(${imgRotation}deg) scale(${imgZoomed ? 1.75 : 1})`,
                                                    }}
                                                    className="max-h-full max-w-full object-contain transition-transform duration-150"
                                                />
                                            </div>

                                            <div className="space-y-0.5 text-[11px] font-mono text-neutral-400">
                                                {selectedFinding.record.exif_taken_at && (
                                                    <p>EXIF captura: {selectedFinding.record.exif_taken_at}</p>
                                                )}
                                                {selectedFinding.record.image_sha256 && (
                                                    <p>SHA-256: {selectedFinding.record.image_sha256.slice(0, 16)}...</p>
                                                )}
                                            </div>
                                        </>
                                    ) : (
                                        <div className="h-72 flex items-center justify-center border-b border-neutral-100 text-xs text-neutral-400">
                                            Este registro no posee imagen de ticket adjunta.
                                        </div>
                                    )}
                                </div>

                                {/* Right: System Details + Corrective Actions */}
                                <div className="space-y-5">
                                    <div className="space-y-2">
                                        <h3 className="text-xs font-medium text-neutral-900">Datos en sistema</h3>
                                        <div className="divide-y divide-neutral-100 border-t border-b border-neutral-100 text-xs">
                                            <div className="py-2 flex items-center justify-between">
                                                <span className="text-neutral-500">Ticket / Fecha</span>
                                                <span className="font-mono tabular-nums text-neutral-900">
                                                    #{selectedFinding.record.ticket_number} · {toCaracasDateParts(selectedFinding.record.fuel_date)?.date || "—"} {toCaracasDateParts(selectedFinding.record.fuel_date)?.time || ""}
                                                </span>
                                            </div>
                                            <div className="py-2 flex items-center justify-between">
                                                <span className="text-neutral-500">Litros / Tanque unidad</span>
                                                <span className="font-mono tabular-nums text-neutral-900">
                                                    {selectedFinding.record.liters} L
                                                    {selectedFinding.tankCapacity ? ` / ${selectedFinding.tankCapacity} L` : ""}
                                                </span>
                                            </div>
                                            <div className="py-2 flex items-center justify-between">
                                                <span className="text-neutral-500">Kilometraje / Recorrido</span>
                                                <span className="font-mono tabular-nums text-neutral-900">
                                                    {selectedFinding.record.mileage.toLocaleString()} km
                                                    {selectedFinding.deltaKm !== null ? ` (+${selectedFinding.deltaKm} km)` : ""}
                                                </span>
                                            </div>
                                            <div className="py-2 flex items-center justify-between">
                                                <span className="text-neutral-500">Conductor / Supervisor</span>
                                                <span className="text-neutral-900">
                                                    {selectedFinding.record.driver_name} · {selectedFinding.record.supervisor_name || "Supervisor"}
                                                </span>
                                            </div>
                                        </div>
                                    </div>

                                    {selectedFinding.flags.length > 0 && (
                                        <div className="space-y-1.5">
                                            <h3 className="text-xs font-medium text-neutral-900">Hallazgos detectados</h3>
                                            <div className="space-y-1.5">
                                                {selectedFinding.flags.map((fl, idx) => (
                                                    <div key={`${fl.code}-${idx}`} className="text-xs flex items-start gap-2">
                                                        <span
                                                            className={cn(
                                                                "mt-1.5 w-1.5 h-1.5 rounded-full shrink-0",
                                                                fl.severity === "critical" ? "bg-red-600" : "bg-amber-500"
                                                            )}
                                                        />
                                                        <div>
                                                            <span className={fl.severity === "critical" ? "font-medium text-red-600" : "font-medium text-neutral-900"}>
                                                                {fl.title}:
                                                            </span>{" "}
                                                            <span className="text-neutral-500">{fl.detail}</span>
                                                        </div>
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    )}

                                    {!excelModeName ? (
                                        <div className="pt-3 border-t border-neutral-100 space-y-4">
                                            <div className="grid grid-cols-3 gap-4">
                                                <div className="space-y-1">
                                                    <label className="text-[11px] text-neutral-500">Litros reales</label>
                                                    <input
                                                        type="number"
                                                        step="0.01"
                                                        value={editLiters}
                                                        onChange={(e) => setEditLiters(e.target.value)}
                                                        className="w-full bg-transparent border-b border-neutral-200 focus:border-neutral-900 py-1 text-sm font-mono tabular-nums outline-none"
                                                    />
                                                </div>
                                                <div className="space-y-1">
                                                    <label className="text-[11px] text-neutral-500">N° ticket</label>
                                                    <input
                                                        type="text"
                                                        value={editTicket}
                                                        onChange={(e) => setEditTicket(e.target.value)}
                                                        className="w-full bg-transparent border-b border-neutral-200 focus:border-neutral-900 py-1 text-sm font-mono outline-none"
                                                    />
                                                </div>
                                                <div className="space-y-1">
                                                    <label className="text-[11px] text-neutral-500">Kilometraje</label>
                                                    <input
                                                        type="number"
                                                        value={editMileage}
                                                        onChange={(e) => setEditMileage(e.target.value)}
                                                        className="w-full bg-transparent border-b border-neutral-200 focus:border-neutral-900 py-1 text-sm font-mono tabular-nums outline-none"
                                                    />
                                                </div>
                                            </div>

                                            <div className="space-y-1">
                                                <label className="text-[11px] text-neutral-500">Nota / justificación de auditoría</label>
                                                <input
                                                    type="text"
                                                    value={actionNote}
                                                    onChange={(e) => setActionNote(e.target.value)}
                                                    placeholder="Ej. Foto muestra 30 L en lugar de 38 L"
                                                    className="w-full bg-transparent border-b border-neutral-200 focus:border-neutral-900 py-1 text-sm outline-none"
                                                />
                                            </div>

                                            <div className="flex flex-wrap items-center justify-between gap-4 pt-2">
                                                <button
                                                    type="button"
                                                    disabled={submittingAction}
                                                    onClick={() => handleResolveStatus("annulled", true)}
                                                    className="inline-flex items-center gap-1.5 text-xs font-medium text-red-600 hover:text-red-700 transition-colors disabled:opacity-40 active:scale-[0.985]"
                                                >
                                                    <X className="w-3.5 h-3.5" strokeWidth={1.5} />
                                                    Anular ticket
                                                </button>

                                                <div className="flex items-center gap-5">
                                                    <button
                                                        type="button"
                                                        disabled={submittingAction}
                                                        onClick={() => handleResolveStatus("approved", true)}
                                                        className="inline-flex items-center gap-1.5 text-xs text-neutral-600 hover:text-neutral-900 transition-colors disabled:opacity-40 active:scale-[0.985]"
                                                    >
                                                        <CheckCircle2 className="w-3.5 h-3.5" strokeWidth={1.25} />
                                                        Aprobar y siguiente
                                                    </button>
                                                    <button
                                                        type="button"
                                                        disabled={submittingAction}
                                                        onClick={() => handleApplyCorrection(true)}
                                                        className="inline-flex items-center gap-1.5 text-xs font-medium text-neutral-900 underline underline-offset-4 hover:text-neutral-600 transition-colors disabled:opacity-40 active:scale-[0.985]"
                                                    >
                                                        <PenLine className="w-3.5 h-3.5" strokeWidth={1.25} />
                                                        {submittingAction ? "Aplicando..." : "Corregir y siguiente"}
                                                    </button>
                                                </div>
                                            </div>
                                        </div>
                                    ) : (
                                        <p className="text-xs text-neutral-400 pt-2 border-t border-neutral-100">
                                            Vista de revisión sobre Excel exportado. Cambia al modo base de datos para aplicar correcciones directas.
                                        </p>
                                    )}
                                </div>
                            </div>
                        </>
                    )}
                </DialogContent>
            </Dialog>
        </main>
    )
}
