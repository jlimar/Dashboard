export type AuditSeverity = 'critical' | 'warning' | 'info'

export type AuditStatus =
  | 'pending'
  | 'passed'
  | 'warning'
  | 'critical'
  | 'approved'
  | 'corrected'
  | 'annulled'

export type AuditFlagCode =
  | 'OCR_LITERS_MISMATCH'
  | 'OCR_TICKET_MISMATCH'
  | 'OCR_DATE_MISMATCH'
  | 'OCR_VEHICLE_MISMATCH'
  | 'OCR_PAPER_ANNULLED'
  | 'OCR_STAMPED_RECEIPT'
  | 'DUPLICATE_PHYSICAL_TICKET'
  | 'DUPLICATE_IMAGE_HASH'
  | 'EXIF_DATE_MISMATCH'
  | 'EXCEEDS_TANK_CAPACITY'
  | 'SUSPICIOUS_OVERFILL'
  | 'LOW_EFFICIENCY'
  | 'KM_BACKWARDS'
  | 'KM_ZERO'
  | 'ODOMETER_STUCK'
  | 'SAME_DAY_REFUEL'
  | 'OUTLIER_LITERS'
  | 'NO_PHOTO'
  | 'BROKEN_PHOTO'
  | 'ODD_HOUR'

export interface AuditFlag {
  code: AuditFlagCode
  severity: AuditSeverity
  title: string
  detail: string
  expectedValue?: string
  actualValue?: string
  literDelta?: number
}

export interface OcrTicketResult {
  ticket_number: string | null
  date: string | null // YYYY-MM-DD
  time: string | null
  vehicle_text: string | null
  plate: string | null
  liters: number | null
  mileage: number | null
  driver: string | null
  has_stamp: boolean
  is_annulled_on_paper: boolean
  confidence: 'high' | 'medium' | 'low'
  observations: string | null
}

export interface AuditVehicleInfo {
  id: string
  codigo?: string | null
  placa?: string | null
  modelo?: string | null
  tipo?: string | null
  capacidad_tanque?: string | null
  odometro_averiado?: boolean | null
}

export interface AuditRecordInput {
  id: string
  ticket_number: string
  fuel_date: string
  vehicle_id: string
  talonario_vehiculo_id?: string | null
  driver_name: string
  liters: number
  mileage: number
  ticket_url?: string | null
  notes?: string | null
  void_reason?: string | null
  status?: string | null
  supervisor_name?: string | null
  vehicle?: AuditVehicleInfo | null
  // Existing audit / telemetry fields
  ocr?: OcrTicketResult | null
  exif_taken_at?: string | null
  image_sha256?: string | null
  broken_photo?: boolean | null
  audit_status?: AuditStatus | null
  resolution_note?: string | null
  audited_at?: string | null
}

export interface AuditFinding {
  logId: string
  record: AuditRecordInput
  computedStatus: AuditStatus
  effectiveStatus: AuditStatus
  severityScore: number
  flags: AuditFlag[]
  suggestedLitersDelta: number
  deltaKm: number | null
  kmPerLiter: number | null
  tankCapacity: number | null
}

export interface AuditSummary {
  totalRecords: number
  activeRecords: number
  totalActiveLiters: number
  criticalCount: number
  warningCount: number
  passedCount: number
  resolvedCount: number
  noPhotoCount: number
  verifiedPhotosCount: number
  estimatedExcessLiters: number
  invoiceLiters: number | null
  invoiceDifference: number | null
}

export interface DailyAuditBreakdown {
  date: string
  activeCount: number
  systemLiters: number
  stationLiters: number | null
  differenceLiters: number | null
  criticalCount: number
  warningCount: number
  noPhotoCount: number
  unreviewedCount: number
}

const VENEZUELA_OFFSET_MS = 4 * 60 * 60 * 1000

/**
 * Normalizes a ticket string to its integer-stripped form for cross-matching ("0005" -> "5").
 */
export function normalizeTicketDigits(ticket?: string | number | null): string {
  if (ticket === null || ticket === undefined) return ''
  const digits = String(ticket).replace(/\D/g, '')
  if (!digits) return ''
  const parsed = Number.parseInt(digits, 10)
  return Number.isNaN(parsed) ? '' : String(parsed)
}

/**
 * Extracts YYYY-MM-DD and HH:mm in America/Caracas (-04:00) consistently regardless of server TZ.
 */
export function toCaracasDateParts(isoOrDate?: string | null): { date: string; time: string; minutesOfDay: number; dayOfWeek: number } | null {
  if (!isoOrDate) return null
  const trimmed = isoOrDate.trim()
  // Pure date YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const dt = new Date(`${trimmed}T12:00:00Z`)
    return {
      date: trimmed,
      time: '00:00',
      minutesOfDay: 0,
      dayOfWeek: dt.getUTCDay(),
    }
  }
  const parsed = new Date(trimmed)
  if (Number.isNaN(parsed.getTime())) return null
  const shifted = new Date(parsed.getTime() - VENEZUELA_OFFSET_MS)
  const y = shifted.getUTCFullYear()
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shifted.getUTCDate()).padStart(2, '0')
  const hh = String(shifted.getUTCHours()).padStart(2, '0')
  const mm = String(shifted.getUTCMinutes()).padStart(2, '0')
  return {
    date: `${y}-${m}-${d}`,
    time: `${hh}:${mm}`,
    minutesOfDay: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
    dayOfWeek: shifted.getUTCDay(),
  }
}

export function diffCalendarDays(dateA: string, dateB: string): number {
  const a = new Date(`${dateA}T12:00:00Z`).getTime()
  const b = new Date(`${dateB}T12:00:00Z`).getTime()
  if (Number.isNaN(a) || Number.isNaN(b)) return 0
  return Math.round(Math.abs(a - b) / (1000 * 60 * 60 * 24))
}

/**
 * Resolves vehicle fuel tank capacity (liters) from `capacidad_tanque` with safe model/type fallbacks.
 */
export function resolveTankCapacity(vehicle?: AuditVehicleInfo | null): { capacity: number | null; inferred: boolean } {
  if (!vehicle) return { capacity: null, inferred: false }
  const raw = vehicle.capacidad_tanque ? Number.parseFloat(String(vehicle.capacidad_tanque).replace(/[^\d.]/g, '')) : NaN
  if (!Number.isNaN(raw) && raw > 0) {
    return { capacity: raw, inferred: false }
  }
  const text = `${vehicle.tipo || ''} ${vehicle.modelo || ''}`.toLowerCase()
  if (text.includes('moto') || text.includes('empire')) return { capacity: 12, inferred: true }
  if (text.includes('triton') || text.includes('f-350')) return { capacity: 150, inferred: true }
  if (text.includes('hilux')) return { capacity: 80, inferred: true }
  if (text.includes('l300') || text.includes('panel')) return { capacity: 55, inferred: true }
  if (text.includes('smilodon') || text.includes('rich')) return { capacity: 60, inferred: true }
  if (text.includes('particular') || text.includes('cerato') || text.includes('glory')) return { capacity: 50, inferred: true }
  return { capacity: null, inferred: false }
}

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

/**
 * Evaluates all deterministic + OCR/EXIF/Hash audit rules across a set of fuel records.
 * Pass historical context logs (or all logs sorted) so vehicle medians and duplicate tickets are detected accurately.
 */
export function runFuelAuditEngine(records: AuditRecordInput[]): AuditFinding[] {
  const activeRecords = records.filter((r) => (r.status || 'active') === 'active')

  // Group active records by vehicle for per-vehicle baselines & chronological km/L
  const byVehicle = new Map<string, AuditRecordInput[]>()
  for (const rec of activeRecords) {
    const list = byVehicle.get(rec.vehicle_id) || []
    list.push(rec)
    byVehicle.set(rec.vehicle_id, list)
  }

  // Sort each vehicle's logs chronologically by fuel_date then ticket_number
  const prevLogById = new Map<string, AuditRecordInput | null>()
  const vehicleMedianLiters = new Map<string, number | null>()
  const vehicleMedianKmPerL = new Map<string, number | null>()
  const sameDayCounts = new Map<string, number>()

  for (const [vehicleId, list] of byVehicle.entries()) {
    list.sort((a, b) => {
      const ta = new Date(a.fuel_date).getTime()
      const tb = new Date(b.fuel_date).getTime()
      if (ta !== tb) return ta - tb
      return Number(normalizeTicketDigits(a.ticket_number) || 0) - Number(normalizeTicketDigits(b.ticket_number) || 0)
    })

    const litersVals: number[] = []
    const kmPerLVals: number[] = []

    for (let i = 0; i < list.length; i++) {
      const curr = list[i]
      const prev = i > 0 ? list[i - 1] : null
      prevLogById.set(curr.id, prev)
      if (curr.liters > 0) litersVals.push(curr.liters)

      const parts = toCaracasDateParts(curr.fuel_date)
      if (parts) {
        const dayKey = `${vehicleId}|${parts.date}`
        sameDayCounts.set(dayKey, (sameDayCounts.get(dayKey) || 0) + 1)
      }

      if (prev && curr.mileage > 0 && prev.mileage > 0 && curr.liters > 0) {
        const dKm = curr.mileage - prev.mileage
        if (dKm >= 10 && dKm <= 2500) {
          kmPerLVals.push(dKm / curr.liters)
        }
      }
    }

    vehicleMedianLiters.set(vehicleId, median(litersVals))
    vehicleMedianKmPerL.set(vehicleId, median(kmPerLVals))
  }

  // Cross-log duplicate checks: image SHA-256 and physical OCR ticket numbers per pad
  const shaCounts = new Map<string, AuditRecordInput[]>()
  const ocrTicketPadCounts = new Map<string, AuditRecordInput[]>()
  const regTicketPadCounts = new Map<string, AuditRecordInput[]>()

  for (const rec of activeRecords) {
    if (rec.image_sha256) {
      const arr = shaCounts.get(rec.image_sha256) || []
      arr.push(rec)
      shaCounts.set(rec.image_sha256, arr)
    }
    const padId = rec.talonario_vehiculo_id || rec.vehicle_id
    const regTicket = normalizeTicketDigits(rec.ticket_number)
    if (regTicket) {
      const key = `${padId}|${regTicket}`
      const arr = regTicketPadCounts.get(key) || []
      arr.push(rec)
      regTicketPadCounts.set(key, arr)
    }
    const ocrTicket = normalizeTicketDigits(rec.ocr?.ticket_number)
    if (ocrTicket) {
      const key = `${padId}|${ocrTicket}`
      const arr = ocrTicketPadCounts.get(key) || []
      arr.push(rec)
      ocrTicketPadCounts.set(key, arr)
    }
  }

  return records.map((rec) => {
    const status = rec.status || 'active'
    const { capacity: tankCapacity } = resolveTankCapacity(rec.vehicle)

    if (status !== 'active') {
      const effective: AuditStatus = status === 'annulled' ? 'annulled' : 'passed'
      return {
        logId: rec.id,
        record: rec,
        computedStatus: effective,
        effectiveStatus: rec.audit_status === 'approved' || rec.audit_status === 'corrected' ? rec.audit_status : effective,
        severityScore: 0,
        flags: [],
        suggestedLitersDelta: 0,
        deltaKm: null,
        kmPerLiter: null,
        tankCapacity,
      }
    }

    const flags: AuditFlag[] = []
    const dateParts = toCaracasDateParts(rec.fuel_date)
    const prev = prevLogById.get(rec.id) || null
    const deltaKm = prev && rec.mileage > 0 && prev.mileage > 0 ? rec.mileage - prev.mileage : null
    const kmPerLiter = deltaKm !== null && rec.liters > 0 ? deltaKm / rec.liters : null
    const odometerBroken = Boolean(rec.vehicle?.odometro_averiado)

    // 1. Missing or broken photo
    const hasPhoto = Boolean(rec.ticket_url && rec.ticket_url.trim() !== '' && rec.ticket_url !== 'Sin Foto')
    if (!hasPhoto) {
      flags.push({
        code: 'NO_PHOTO',
        severity: 'critical',
        title: 'Sin foto de respaldo',
        detail: 'Registro activo sin imagen del ticket adjunta.',
        expectedValue: 'Foto JPG',
        actualValue: 'Sin Foto',
      })
    } else if (rec.broken_photo) {
      flags.push({
        code: 'BROKEN_PHOTO',
        severity: 'warning',
        title: 'Enlace de foto no disponible',
        detail: 'La imagen devolvió error 404/NoSuchKey en Storage.',
      })
    }

    // 2. Duplicate image hash
    if (rec.image_sha256) {
      const dups = (shaCounts.get(rec.image_sha256) || []).filter((x) => x.id !== rec.id)
      if (dups.length > 0) {
        flags.push({
          code: 'DUPLICATE_IMAGE_HASH',
          severity: 'critical',
          title: 'Imagen duplicada',
          detail: `Misma foto detectada en Ticket #${dups[0].ticket_number} (${dups[0].liters} L).`,
          literDelta: rec.liters,
        })
      }
    }

    // 3. OCR Vision checks
    if (rec.ocr) {
      if (rec.ocr.is_annulled_on_paper) {
        flags.push({
          code: 'OCR_PAPER_ANNULLED',
          severity: 'critical',
          title: 'Ticket anulado en papel',
          detail: 'La foto indica que el comprobante físico fue anulado o tachado.',
          literDelta: rec.liters,
        })
      }

      if (rec.ocr.liters !== null && Math.abs(rec.liters - rec.ocr.liters) >= 0.5) {
        const delta = Number((rec.liters - rec.ocr.liters).toFixed(2))
        flags.push({
          code: 'OCR_LITERS_MISMATCH',
          severity: 'critical',
          title: 'Diferencia de litros contra foto',
          detail: `Sistema registra ${rec.liters} L, pero el ticket físico muestra ${rec.ocr.liters} L (${delta > 0 ? '+' : ''}${delta} L).`,
          expectedValue: `${rec.ocr.liters} L`,
          actualValue: `${rec.liters} L`,
          literDelta: delta,
        })
      }

      const regTicket = normalizeTicketDigits(rec.ticket_number)
      const ocrTicket = normalizeTicketDigits(rec.ocr.ticket_number)
      const padId = rec.talonario_vehiculo_id || rec.vehicle_id

      if (ocrTicket) {
        const padDups = (ocrTicketPadCounts.get(`${padId}|${ocrTicket}`) || []).filter((x) => x.id !== rec.id)
        if (padDups.length > 0) {
          flags.push({
            code: 'DUPLICATE_PHYSICAL_TICKET',
            severity: 'critical',
            title: 'Ticket físico duplicado',
            detail: `La foto corresponde al Ticket #${rec.ocr.ticket_number}, ya registrado en fila/ticket #${padDups[0].ticket_number} (${padDups[0].liters} L).`,
            expectedValue: `Ticket único`,
            actualValue: `#${rec.ocr.ticket_number} repetido`,
            literDelta: rec.liters,
          })
        }
      }

      if (regTicket && ocrTicket && regTicket !== ocrTicket) {
        const numDiff = Math.abs(Number(regTicket) - Number(ocrTicket))
        flags.push({
          code: 'OCR_TICKET_MISMATCH',
          severity: numDiff === 100 ? 'warning' : 'critical',
          title: 'N° de ticket distinto en foto',
          detail: `Registrado como #${rec.ticket_number}, pero en la foto se lee #${rec.ocr.ticket_number}.`,
          expectedValue: `#${rec.ocr.ticket_number}`,
          actualValue: `#${rec.ticket_number}`,
        })
      }

      if (rec.ocr.date && dateParts) {
        const dDays = diffCalendarDays(rec.ocr.date, dateParts.date)
        if (dDays >= 1) {
          flags.push({
            code: 'OCR_DATE_MISMATCH',
            severity: dDays >= 2 ? 'critical' : 'warning',
            title: 'Fecha del ticket difiere',
            detail: `Registrado el ${dateParts.date}, pero en el ticket físico dice ${rec.ocr.date}.`,
            expectedValue: rec.ocr.date,
            actualValue: dateParts.date,
          })
        }
      }

      if (rec.ocr.has_stamp) {
        flags.push({
          code: 'OCR_STAMPED_RECEIPT',
          severity: 'warning',
          title: 'Ticket con sello previo',
          detail: 'La foto muestra el sello de procesamiento ya estampado sobre el talón (posible recarga tardía o duplicado).',
        })
      }

      if (rec.ocr.plate && rec.vehicle?.placa) {
        const cleanOcrPlate = rec.ocr.plate.replace(/[^A-Z0-9]/gi, '').toUpperCase()
        const cleanSysPlate = rec.vehicle.placa.replace(/[^A-Z0-9]/gi, '').toUpperCase()
        if (cleanOcrPlate.length >= 5 && cleanSysPlate.length >= 5 && cleanOcrPlate !== cleanSysPlate) {
          flags.push({
            code: 'OCR_VEHICLE_MISMATCH',
            severity: 'warning',
            title: 'Placa distinta en talonario',
            detail: `La foto muestra placa ${cleanOcrPlate} (unidad ${cleanSysPlate}). Verificar si fue talonario prestado.`,
            expectedValue: cleanSysPlate,
            actualValue: cleanOcrPlate,
          })
        }
      }
    } else {
      // Even without OCR, check duplicate registered ticket number on same pad
      const padId = rec.talonario_vehiculo_id || rec.vehicle_id
      const regTicket = normalizeTicketDigits(rec.ticket_number)
      if (regTicket) {
        const regDups = (regTicketPadCounts.get(`${padId}|${regTicket}`) || []).filter((x) => x.id !== rec.id)
        if (regDups.length > 0) {
          flags.push({
            code: 'DUPLICATE_PHYSICAL_TICKET',
            severity: 'critical',
            title: 'Número de ticket repetido',
            detail: `El ticket #${rec.ticket_number} aparece ${regDups.length + 1} veces para el mismo talonario.`,
            literDelta: rec.liters,
          })
        }
      }
    }

    // 4. EXIF date check
    if (rec.exif_taken_at && dateParts) {
      const exifParts = toCaracasDateParts(rec.exif_taken_at)
      if (exifParts) {
        const dDays = diffCalendarDays(exifParts.date, dateParts.date)
        if (dDays >= 1) {
          flags.push({
            code: 'EXIF_DATE_MISMATCH',
            severity: dDays >= 2 ? 'critical' : 'warning',
            title: 'Fecha real de foto (EXIF) distinta',
            detail: `La foto fue tomada el ${exifParts.date} ${exifParts.time}, pero la carga se registró el ${dateParts.date}.`,
            expectedValue: exifParts.date,
            actualValue: dateParts.date,
          })
        }
      }
    }

    // 5. Tank capacity check
    if (tankCapacity && rec.liters > tankCapacity * 1.05) {
      const isJustified = Boolean(rec.notes && rec.notes.trim().length >= 5)
      flags.push({
        code: 'EXCEEDS_TANK_CAPACITY',
        severity: isJustified ? 'warning' : 'critical',
        title: 'Excede capacidad de tanque',
        detail: `Carga de ${rec.liters} L supera el tanque de ${tankCapacity} L${isJustified ? ` (Nota: "${rec.notes}")` : ''}.`,
        expectedValue: `<= ${tankCapacity} L`,
        actualValue: `${rec.liters} L`,
      })
    }

    // 6. Same-day multiple refills
    if (dateParts) {
      const dayCount = sameDayCounts.get(`${rec.vehicle_id}|${dateParts.date}`) || 0
      if (dayCount > 1) {
        flags.push({
          code: 'SAME_DAY_REFUEL',
          severity: 'warning',
          title: 'Múltiples cargas el mismo día',
          detail: `Este vehículo tiene ${dayCount} cargas registradas el ${dateParts.date}.`,
        })
      }
    }

    // 7. Mileage & efficiency rules
    if (!odometerBroken && deltaKm !== null) {
      const medKmPerL = vehicleMedianKmPerL.get(rec.vehicle_id) || null
      if (deltaKm < 0) {
        flags.push({
          code: 'KM_BACKWARDS',
          severity: 'critical',
          title: 'Kilometraje en retroceso',
          detail: `Bajó de ${prev!.mileage.toLocaleString()} km a ${rec.mileage.toLocaleString()} km (${deltaKm} km).`,
          expectedValue: `>= ${prev!.mileage}`,
          actualValue: `${rec.mileage}`,
        })
      } else if (deltaKm === 0 && dateParts && toCaracasDateParts(prev!.fuel_date)?.date !== dateParts.date) {
        flags.push({
          code: 'KM_ZERO',
          severity: 'warning',
          title: 'Odómetro sin avance',
          detail: `Kilometraje repetido (${rec.mileage.toLocaleString()} km) respecto a la carga anterior.`,
        })
      } else if (
        tankCapacity &&
        rec.liters >= tankCapacity * 0.75 &&
        deltaKm <= 95 &&
        (!medKmPerL || (kmPerLiter !== null && kmPerLiter < medKmPerL * 0.55))
      ) {
        const expectedL = medKmPerL ? Math.round(deltaKm / medKmPerL) : Math.round(tankCapacity * 0.4)
        const estDelta = rec.liters > expectedL ? Number((rec.liters - expectedL).toFixed(1)) : undefined
        flags.push({
          code: 'SUSPICIOUS_OVERFILL',
          severity: 'critical',
          title: 'Carga desproporcionada al recorrido',
          detail: `Cargó ${rec.liters} L (≥75% del tanque de ${tankCapacity} L) tras recorrer solo ${deltaKm} km (${kmPerLiter?.toFixed(2)} km/L).`,
          expectedValue: medKmPerL ? `~${expectedL} L` : undefined,
          actualValue: `${rec.liters} L`,
          literDelta: estDelta,
        })
      } else if (medKmPerL && kmPerLiter !== null && kmPerLiter < medKmPerL * 0.45 && rec.liters >= (tankCapacity || 30) * 0.5) {
        flags.push({
          code: 'LOW_EFFICIENCY',
          severity: 'warning',
          title: 'Rendimiento anormalmente bajo',
          detail: `Rendimiento de ${kmPerLiter.toFixed(2)} km/L frente a mediana del vehículo (${medKmPerL.toFixed(2)} km/L).`,
        })
      }
    }

    // 8. Statistical liter outlier (only if not already flagged for capacity/overfill/OCR mismatch)
    const medLiters = vehicleMedianLiters.get(rec.vehicle_id) || null
    const hasHighVolumeFlag = flags.some((f) =>
      ['EXCEEDS_TANK_CAPACITY', 'SUSPICIOUS_OVERFILL', 'OCR_LITERS_MISMATCH'].includes(f.code),
    )
    if (!hasHighVolumeFlag && medLiters && rec.liters >= medLiters * 1.6 && rec.liters >= medLiters + 12) {
      flags.push({
        code: 'OUTLIER_LITERS',
        severity: 'warning',
        title: 'Volumen atípico para la unidad',
        detail: `${rec.liters} L supera ampliamente la mediana habitual de esta unidad (${medLiters.toFixed(0)} L).`,
      })
    }

    // 9. Odd hour or Sunday cutoff boundary check
    if (dateParts && (dateParts.minutesOfDay < 6 * 60 + 30 || dateParts.minutesOfDay >= 18 * 60 + 30 || dateParts.dayOfWeek === 0)) {
      flags.push({
        code: 'ODD_HOUR',
        severity: 'warning',
        title: dateParts.dayOfWeek === 0 ? 'Carga registrada en domingo' : 'Carga fuera de horario estándar',
        detail: `Registrada el ${dateParts.date} a las ${dateParts.time}. Verificar pertenencia al corte de factura.`,
      })
    }

    const hasCritical = flags.some((f) => f.severity === 'critical')
    const hasWarning = flags.some((f) => f.severity === 'warning')
    const computedStatus: AuditStatus = hasCritical ? 'critical' : hasWarning ? 'warning' : 'passed'
    const severityScore = flags.reduce((acc, f) => acc + (f.severity === 'critical' ? 10 : f.severity === 'warning' ? 3 : 1), 0)

    // Prioritize deterministic OCR/duplicate delta over heuristic overfill delta
    const ocrOrDupDelta = flags.find(
      (f) => f.literDelta !== undefined && ['OCR_LITERS_MISMATCH', 'DUPLICATE_IMAGE_HASH', 'DUPLICATE_PHYSICAL_TICKET', 'OCR_PAPER_ANNULLED'].includes(f.code),
    )?.literDelta
    const fallbackDelta = flags.find((f) => f.literDelta !== undefined)?.literDelta || 0
    const suggestedLitersDelta = ocrOrDupDelta !== undefined ? ocrOrDupDelta : fallbackDelta

    const effectiveStatus: AuditStatus =
      rec.audit_status === 'approved' || rec.audit_status === 'corrected' ? rec.audit_status : computedStatus

    return {
      logId: rec.id,
      record: rec,
      computedStatus,
      effectiveStatus,
      severityScore,
      flags,
      suggestedLitersDelta,
      deltaKm,
      kmPerLiter,
      tankCapacity,
    }
  })
}

export function computeAuditSummary(findings: AuditFinding[], invoiceLiters: number | null = null): AuditSummary {
  const active = findings.filter((f) => (f.record.status || 'active') === 'active')
  const totalActiveLiters = active.reduce((s, f) => s + (Number(f.record.liters) || 0), 0)

  let criticalCount = 0
  let warningCount = 0
  let passedCount = 0
  let resolvedCount = 0
  let noPhotoCount = 0
  let verifiedPhotosCount = 0
  let estimatedExcessLiters = 0

  // Prevent double counting excess liters when duplicate physical tickets share the same pair
  const countedDuplicateGroups = new Set<string>()

  for (const f of active) {
    if (f.record.image_sha256 || f.record.exif_taken_at || f.record.audited_at) verifiedPhotosCount++
    if (f.flags.some((fl) => fl.code === 'NO_PHOTO')) noPhotoCount++

    if (f.effectiveStatus === 'approved' || f.effectiveStatus === 'corrected') {
      resolvedCount++
      continue
    }

    if (f.effectiveStatus === 'critical') criticalCount++
    else if (f.effectiveStatus === 'warning') warningCount++
    else passedCount++

    if (f.suggestedLitersDelta > 0) {
      const dupFlag = f.flags.find((fl) => fl.code === 'DUPLICATE_PHYSICAL_TICKET' || fl.code === 'DUPLICATE_IMAGE_HASH')
      if (dupFlag) {
        const padKey = `${f.record.talonario_vehiculo_id || f.record.vehicle_id}|${normalizeTicketDigits(f.record.ocr?.ticket_number || f.record.ticket_number)}`
        if (!countedDuplicateGroups.has(padKey)) {
          countedDuplicateGroups.add(padKey)
          // Only count the extra duplicate(s), keeping 1 copy valid
          estimatedExcessLiters += f.suggestedLitersDelta
        }
      } else {
        estimatedExcessLiters += f.suggestedLitersDelta
      }
    }
  }

  return {
    totalRecords: findings.length,
    activeRecords: active.length,
    totalActiveLiters: Number(totalActiveLiters.toFixed(2)),
    criticalCount,
    warningCount,
    passedCount,
    resolvedCount,
    noPhotoCount,
    verifiedPhotosCount,
    estimatedExcessLiters: Number(estimatedExcessLiters.toFixed(2)),
    invoiceLiters,
    invoiceDifference: invoiceLiters !== null ? Number((totalActiveLiters - invoiceLiters).toFixed(2)) : null,
  }
}

/**
 * Aggregates findings day-by-day (in America/Caracas -04:00) and computes differences against
 * daily station pump totals so discrepancies (e.g. +8L or +30L) are spotted on the same day.
 */
export function computeDailyBreakdown(
  findings: AuditFinding[],
  stationTotalsMap: Record<string, { station_liters: number; notes?: string | null }> = {},
): DailyAuditBreakdown[] {
  const byDate = new Map<string, DailyAuditBreakdown>()

  for (const f of findings) {
    if ((f.record.status || 'active') !== 'active') continue
    const parts = toCaracasDateParts(f.record.fuel_date)
    if (!parts) continue

    const entry = byDate.get(parts.date) || {
      date: parts.date,
      activeCount: 0,
      systemLiters: 0,
      stationLiters: stationTotalsMap[parts.date] ? Number(stationTotalsMap[parts.date].station_liters) : null,
      differenceLiters: null,
      criticalCount: 0,
      warningCount: 0,
      noPhotoCount: 0,
      unreviewedCount: 0,
    }

    entry.activeCount += 1
    entry.systemLiters = Number((entry.systemLiters + (Number(f.record.liters) || 0)).toFixed(2))
    if (f.flags.some((fl) => fl.code === 'NO_PHOTO' || fl.code === 'BROKEN_PHOTO')) {
      entry.noPhotoCount += 1
    }
    if (f.effectiveStatus === 'critical') {
      entry.criticalCount += 1
      entry.unreviewedCount += 1
    } else if (f.effectiveStatus === 'warning') {
      entry.warningCount += 1
      entry.unreviewedCount += 1
    }

    byDate.set(parts.date, entry)
  }

  for (const [dateKey, st] of Object.entries(stationTotalsMap)) {
    if (!byDate.has(dateKey)) {
      byDate.set(dateKey, {
        date: dateKey,
        activeCount: 0,
        systemLiters: 0,
        stationLiters: Number(st.station_liters),
        differenceLiters: Number((-Number(st.station_liters)).toFixed(2)),
        criticalCount: 0,
        warningCount: 0,
        noPhotoCount: 0,
        unreviewedCount: 0,
      })
    }
  }

  const list = Array.from(byDate.values())
  for (const item of list) {
    if (item.stationLiters !== null) {
      item.differenceLiters = Number((item.systemLiters - item.stationLiters).toFixed(2))
    }
  }

  list.sort((a, b) => b.date.localeCompare(a.date))
  return list
}
