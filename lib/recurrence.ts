// Motor de recurrencia y generación de occurrences (modelo materializado).
// Ancla del plan: Europe/Madrid. Las horas "HH:MM" son de Madrid.
import { weekdayOfDay, dayDiff, addDays, mondayOf, isDueToday } from "./madrid";
import { doseLevelForDay } from "./schedule";

// Epoch (un lunes) para numerar las quincenas de forma estable.
const BIWEEK_EPOCH = "2026-01-05"; // lunes

export type ItemLike = {
  id: string;
  dose: string;
  category: string;
  recurrence: string; // DAILY | EVERY_N_DAYS | WEEKDAYS | SPECIFIC_DATES | WEEKLY | BIWEEKLY
  intervalDays: number | null;
  anchorDay: string | null;
  weekdays: string | null; // JSON [1,3,5]
  specificDates: string | null; // JSON ["2026-08-07", ...]
  cycleStartDay: string | null;
  doseLevels: string; // JSON
  times: string; // JSON (legado; solo se usa al derivar slots)
  doseDays?: string | null; // legado
};

function parseArr(s: string | null | undefined): unknown[] {
  try { const v = JSON.parse(s || "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}

// ¿Es un item de tipo "período" (semanal/quincenal, sin hora fija, una toma por período)?
export function isPeriodItem(item: { recurrence: string }): boolean {
  return item.recurrence === "WEEKLY" || item.recurrence === "BIWEEKLY";
}

// Maintenance foods: se agendan RODANTE ("cada N días desde la última toma"), no en grilla fija.
export const MAINT_CATS = new Set(["THREE_WEEK", "WEEKLY", "BIWEEKLY", "MAINTENANCE"]);
export function isMaintenance(item: { category: string }): boolean {
  return MAINT_CATS.has(item.category);
}
// Cadencia rodante en días (editable por admin vía intervalDays; si no, según la frecuencia).
export function maintInterval(item: { category: string; intervalDays?: number | null }): number {
  if (item.intervalDays && item.intervalDays > 0) return item.intervalDays;
  if (item.category === "BIWEEKLY") return 14;
  if (item.category === "WEEKLY") return 7;
  return 2; // 3x/semana y MAINTENANCE: ~cada 2 días
}

// Día `w` (0=dom..6=sáb) dentro de la semana cuyo lunes es `monday`.
function dayInWeek(monday: string, w: number): string {
  return addDays(monday, (w - 1 + 7) % 7); // lunes(1)→+0 ... sábado(6)→+5, domingo(0)→+6
}

type MaintSchedule = { category: string; recurrence?: string; intervalDays?: number | null; specificDates?: string | null; weekdays?: string | null };

// ¿El item está anclado a un DÍA FIJO de la semana (semanal/quincenal con weekdays[0])?
export function anchorWeekday(item: MaintSchedule): number | null {
  if (item.intervalDays && item.intervalDays > 0) return null;
  if (item.category !== "WEEKLY" && item.category !== "BIWEEKLY") return null;
  const t = (parseArr(item.weekdays) as number[])[0];
  return typeof t === "number" ? t : null;
}

// ¿Todavía quedan fechas específicas futuras (esquema escalonado en curso, p.ej. pulpo diario)?
export function hasFutureSpecificDates(item: MaintSchedule, today: string): boolean {
  return (parseArr(item.specificDates) as string[]).some((d) => typeof d === "string" && d >= today);
}

// Día anclado DENTRO del período (semana/quincena) que contiene a `day`. null si no está anclado.
// Puede ser anterior a `day` (p.ej. el sábado de esta semana ya pasó) = toma de este período aún pendiente.
export function periodAnchorDay(item: MaintSchedule, day: string): string | null {
  const t = anchorWeekday(item);
  if (t == null) return null;
  const start = periodBounds({ recurrence: item.recurrence ?? item.category }, day).start;
  return dayInWeek(start, t);
}

// Próxima fecha de un maintenance food a partir de `fromDate` (la última toma resuelta).
// 1) FECHAS ESPECÍFICAS (esquemas escalonados: pulpo, cacahuete): la siguiente de la lista.
// 2) DÍA FIJO DE LA SEMANA con ventana de período: la toma vive en su semana/quincena; si se
//    cumple cualquier día de ese período, la siguiente cae el MISMO día del período siguiente.
// 3) Legado 3x/semana (L/X/V). 4) Cada N días fijos.
export function nextMaintDue(item: MaintSchedule, fromDate: string): string {
  const dates = (parseArr(item.specificDates) as string[]).filter((d) => typeof d === "string").sort();
  const nextDate = dates.find((d) => d > fromDate);
  if (nextDate) return nextDate;

  const t = anchorWeekday(item);
  if (t != null) {
    if (item.category === "BIWEEKLY") {
      const start = addDays(BIWEEK_EPOCH, biweekIndex(fromDate) * 14); // lunes de la quincena de fromDate
      return dayInWeek(addDays(start, 14), t); // mismo día, quincena siguiente
    }
    return dayInWeek(addDays(mondayOf(fromDate), 7), t); // mismo día, semana siguiente
  }

  if (dates.length > 0) return addDays(fromDate, 7); // lista agotada y sin ancla → semanal
  if (item.category === "THREE_WEEK") {
    return addDays(fromDate, weekdayOfDay(fromDate) === 5 ? 3 : 2); // viernes(5) → lunes; resto → +2
  }
  return addDays(fromDate, maintInterval(item));
}

// PRIMERA fecha (cuando no hay toma previa): primera fecha específica / primer día anclado >= hoy.
export function firstMaintDue(item: MaintSchedule, today: string): string {
  const dates = (parseArr(item.specificDates) as string[]).filter((d) => typeof d === "string").sort();
  const f = dates.find((d) => d >= today);
  if (f) return f;

  const t = anchorWeekday(item);
  if (t != null) {
    if (item.category === "BIWEEKLY") {
      const start = addDays(BIWEEK_EPOCH, biweekIndex(today) * 14);
      const d = dayInWeek(start, t);
      return d >= today ? d : dayInWeek(addDays(start, 14), t);
    }
    const d = dayInWeek(mondayOf(today), t);
    return d >= today ? d : dayInWeek(addDays(mondayOf(today), 7), t);
  }
  return today;
}

// Deriva la recurrencia nueva a partir de los campos viejos (usado en el backfill).
export function deriveRecurrence(old: {
  category: string; intervalDays: number | null; doseDays: string | null;
}): { recurrence: string; weekdays: string | null; specificDates: string | null } {
  const hasDoseDays = old.doseDays && old.doseDays !== "[]";
  if (old.category === "WEEKLY") return { recurrence: "WEEKLY", weekdays: null, specificDates: null };
  if (old.category === "BIWEEKLY") return { recurrence: "BIWEEKLY", weekdays: null, specificDates: null };
  if (hasDoseDays) return { recurrence: "SPECIFIC_DATES", weekdays: null, specificDates: old.doseDays! };
  if (old.category === "THREE_WEEK") return { recurrence: "WEEKDAYS", weekdays: JSON.stringify([1, 3, 5]), specificDates: null };
  if (old.intervalDays) return { recurrence: "EVERY_N_DAYS", weekdays: null, specificDates: null };
  return { recurrence: "DAILY", weekdays: null, specificDates: null };
}

// ¿Toca este item ESE día? (solo para items diarios; los de período se generan por período.)
export function isDueOn(item: ItemLike, day: string): boolean {
  if (isPeriodItem(item)) return false;
  if (item.cycleStartDay && day < item.cycleStartDay) return false;
  switch (item.recurrence) {
    case "SPECIFIC_DATES":
      return (parseArr(item.specificDates) as string[]).includes(day);
    case "WEEKDAYS":
      return (parseArr(item.weekdays) as number[]).includes(weekdayOfDay(day));
    case "EVERY_N_DAYS":
      return !!(item.intervalDays && item.anchorDay && isDueToday(item.intervalDays, item.anchorDay, day));
    case "DAILY":
    default:
      return true;
  }
}

// Dosis congelada para un día (resuelve la escalera si corresponde).
export function resolveDose(item: ItemLike, day: string): string {
  const levels = parseArr(item.doseLevels) as string[];
  if (levels.length > 0 && item.cycleStartDay) {
    return levels[doseLevelForDay(item.cycleStartDay, levels.length, day)] ?? item.dose;
  }
  return item.dose;
}

// --- Horarios que cambian entre semana (L-V) y fin de semana (S-D) ---
// Clave: itemId → (label de slot → { weekday, weekend }). Si el item+slot no está aquí,
// se usa la hora fija del slot tal cual. weekdayOfDay: 0=dom .. 6=sáb → finde = 6 o 0.
// Cambiar estos valores recalcula las tomas futuras.
// Solo el MagneCit del mediodía varía entre semana/finde; el resto son horas fijas (en el slot).
const WEEKDAY_TIME_OVERRIDES: Record<string, Record<string, { weekday: string; weekend: string }>> = {
  "med-magnecit": {
    "mediodía": { weekday: "16:45", weekend: "13:45" },
  },
};

// Hora del plan para una toma concreta: aplica el override finde/entre-semana si el
// item+slot lo define; si no, la hora fija del slot. `day` = fecha de la toma (ancla MAD).
export function plannedTimeFor(itemId: string, slotLabel: string, slotTime: string | null, day: string): string | null {
  const ov = WEEKDAY_TIME_OVERRIDES[itemId]?.[slotLabel];
  if (!ov) return slotTime;
  const wd = weekdayOfDay(day);
  return wd === 0 || wd === 6 ? ov.weekend : ov.weekday;
}

// Hora sugerida por defecto de los maintenance de la mañana (no tienen hora fija):
// 08:00 de lunes a viernes, 09:00 sábados y domingos (se levantan más tarde el finde).
export function maintMorningDefault(day: string): string {
  const wd = weekdayOfDay(day); // 0=domingo, 6=sábado
  return wd === 0 || wd === 6 ? "09:00" : "08:00";
}

// Clave de período: diario = la fecha; semanal = lunes de la semana; quincenal = índice de quincena.
export function periodKeyFor(item: { recurrence: string }, day: string): string {
  if (item.recurrence === "WEEKLY") return "W:" + mondayOf(day);
  if (item.recurrence === "BIWEEKLY") return "BW:" + biweekIndex(day);
  return day;
}

function biweekIndex(day: string): number {
  return Math.floor(dayDiff(BIWEEK_EPOCH, mondayOf(day)) / 14);
}

// Límites del período que contiene a `day` (para semanal/quincenal).
export function periodBounds(item: { recurrence: string }, day: string): { start: string; end: string } {
  if (item.recurrence === "WEEKLY") { const s = mondayOf(day); return { start: s, end: addDays(s, 6) }; }
  if (item.recurrence === "BIWEEKLY") { const s = addDays(BIWEEK_EPOCH, biweekIndex(day) * 14); return { start: s, end: addDays(s, 13) }; }
  return { start: day, end: day };
}

// dueDate = FIN del período (así una toma "de esta semana" no se marca atrasada hasta que el período termina).
export function periodDueDate(item: { recurrence: string }, day: string): string {
  return periodBounds(item, day).end;
}

// --- Etiquetas de slot estables (por posición) ---
export function slotLabels(n: number): string[] {
  if (n <= 1) return ["único"];
  if (n === 2) return ["mañana", "noche"];
  if (n === 3) return ["mañana", "mediodía", "noche"];
  if (n === 4) return ["mañana", "mediodía", "tarde", "noche"];
  return Array.from({ length: n }, (_, i) => `slot${i + 1}`);
}

function toMin(hhmm: string): number {
  const m = hhmm.match(/(\d{1,2}):(\d{2})/);
  return m ? +m[1] * 60 + +m[2] : 0;
}

// Mapea el "slot" viejo de un Intake ("HH:MM" o "u") al slot nuevo más cercano.
// Devuelve { label, distMin } (distMin = distancia en minutos; grande = revisar).
export function mapOldSlot(oldSlot: string, slots: { label: string; time: string | null }[]): { label: string; distMin: number } {
  if (slots.length === 0) return { label: "único", distMin: 0 };
  if (oldSlot === "u" || slots.every((s) => s.time == null)) {
    const u = slots.find((s) => s.time == null) ?? slots[0];
    return { label: u.label, distMin: 0 };
  }
  const t = toMin(oldSlot);
  let best = slots[0], bestD = Infinity;
  for (const s of slots) {
    if (s.time == null) continue;
    const d = Math.abs(toMin(s.time) - t);
    if (d < bestD) { bestD = d; best = s; }
  }
  return { label: best.label, distMin: bestD };
}
