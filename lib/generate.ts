// Generación idempotente de occurrences. Nunca sobrescribe una fila existente
// (el pasado y lo ya marcado quedan congelados). Sirve para el backfill y para el runtime.
import { addDays } from "./madrid";
import { ItemLike, isDueOn, isPeriodItem, isMaintenance, nextMaintDue, firstMaintDue, anchorWeekday, hasFutureSpecificDates, periodAnchorDay, resolveDose, periodKeyFor, periodDueDate, plannedTimeFor } from "./recurrence";

type SlotRow = { id: string; label: string; time: string | null; active: boolean };
type ItemWithSlots = ItemLike & { active: boolean; category: string; slots: SlotRow[] };

// Genera las occurrences NO-maintenance (medicinas, treatment) en [fromDay..toDay].
// Los maintenance foods se agendan aparte (rodante), en ensureMaintenanceRolling.
export async function generateOccurrences(
  prisma: any,
  fromDay: string,
  toDay: string,
  today: string,
): Promise<{ created: number }> {
  const items: ItemWithSlots[] = await prisma.item.findMany({
    where: { active: true },
    include: { slots: { where: { active: true } } },
  });

  const existing = new Set<string>();
  const rows: { itemId: string; slotId: string; periodKey: string }[] = await prisma.doseOccurrence.findMany({
    select: { itemId: true, slotId: true, periodKey: true },
  });
  for (const r of rows) existing.add(`${r.itemId}|${r.slotId}|${r.periodKey}`);

  const toCreate: any[] = [];
  const seenPeriod = new Set<string>();

  for (let d = fromDay; d <= toDay; d = addDays(d, 1)) {
    for (const item of items) {
      if (item.slots.length === 0) continue;
      if (isMaintenance(item)) continue; // rodante, aparte
      if (isPeriodItem(item)) {
        const pk = periodKeyFor(item, d);
        const slot = item.slots.find((s) => s.time == null) ?? item.slots[0];
        const key = `${item.id}|${slot.id}|${pk}`;
        if (seenPeriod.has(key) || existing.has(key)) continue;
        seenPeriod.add(key);
        const dueDate = periodDueDate(item, d);
        toCreate.push({ itemId: item.id, slotId: slot.id, periodKey: pk, dueDate, plannedTime: null, plannedDose: item.dose, status: dueDate < today ? "MISSED" : "PENDING" });
      } else {
        if (!isDueOn(item, d)) continue;
        for (const slot of item.slots) {
          const key = `${item.id}|${slot.id}|${d}`;
          if (existing.has(key)) continue;
          toCreate.push({ itemId: item.id, slotId: slot.id, periodKey: d, dueDate: d, plannedTime: plannedTimeFor(item.id, slot.label, slot.time, d), plannedDose: resolveDose(item, d), status: d < today ? "MISSED" : "PENDING" });
        }
      }
    }
  }

  if (toCreate.length > 0) await prisma.doseOccurrence.createMany({ data: toCreate });
  return { created: toCreate.length };
}

// Última fecha en que un maintenance food se resolvió (TAKEN/SKIPPED).
async function lastResolvedDate(prisma: any, itemId: string): Promise<string | null> {
  const occ = await prisma.doseOccurrence.findMany({ where: { itemId, status: { in: ["TAKEN", "SKIPPED"] } }, select: { dueDate: true, takenTime: true } });
  let best: string | null = null;
  for (const o of occ) {
    const d = /^\d{4}-\d{2}-\d{2}/.test(o.takenTime || "") ? o.takenTime.slice(0, 10) : o.dueDate;
    if (!best || d > best) best = d;
  }
  return best;
}

// Crea la PRÓXIMA toma rodante de un maintenance food. Idempotente por (item, slot, periodKey).
// periodKey: para días anclados usamos la clave de PERÍODO (semana/quincena) para que una toma
// por período sea única; para diario/escalonado usamos la fecha.
export async function createMaintenanceNext(prisma: any, item: { id: string; dose: string }, dueDate: string, periodKey?: string) {
  const slot = await prisma.itemSlot.findFirst({ where: { itemId: item.id, active: true }, orderBy: { sortOrder: "asc" } });
  if (!slot) return;
  const pk = periodKey ?? dueDate;
  await prisma.doseOccurrence.upsert({
    where: { itemId_slotId_periodKey: { itemId: item.id, slotId: slot.id, periodKey: pk } },
    update: {},
    create: { itemId: item.id, slotId: slot.id, periodKey: pk, dueDate, plannedTime: null, plannedDose: item.dose, status: "PENDING" },
  });
}

// Fecha real en que se resolvió una occurrence (toma): el día de takenTime si existe, si no la dueDate.
function resolvedDay(o: { takenTime: string | null; dueDate: string }): string {
  return /^\d{4}-\d{2}-\d{2}/.test(o.takenTime || "") ? (o.takenTime as string).slice(0, 10) : o.dueDate;
}

// Asegura que cada maintenance food tenga UNA "próxima toma" abierta.
export async function ensureMaintenanceRolling(prisma: any, today: string) {
  const items = await prisma.item.findMany({ where: { active: true } });
  for (const it of items) {
    if (!isMaintenance(it)) continue;
    const open = await prisma.doseOccurrence.count({ where: { itemId: it.id, status: { in: ["PENDING", "POSTPONED"] } } });
    if (open > 0) continue; // ya hay una próxima abierta

    const anchored = anchorWeekday(it) != null && !hasFutureSpecificDates(it, today);
    if (anchored) {
      // DÍA FIJO (semanal/quincenal) anclado a la SEMANA REAL: la próxima es el día anclado del
      // primer período (desde hoy) SIN toma registrada, juzgando el período por la FECHA REAL de
      // la toma (no por el "slot" que podía haberse adelantado). Evita que las tomas tempranas
      // o dobles "banquen" semanas futuras.
      const resolved = await prisma.doseOccurrence.findMany({
        where: { itemId: it.id, status: { in: ["TAKEN", "SKIPPED"] } },
        select: { takenTime: true, dueDate: true },
      });
      const filled = new Set<string>(resolved.map((r: any) => periodKeyFor(it, resolvedDay(r))));
      let due = periodAnchorDay(it, today) as string; // día anclado del período en curso (puede estar vencido)
      let guard = 0;
      while (guard++ < 70 && filled.has(periodKeyFor(it, due))) due = nextMaintDue(it, due);
      await createMaintenanceNext(prisma, it, due, periodKeyFor(it, due));
    } else {
      // Diario / fase escalonada (fechas específicas) / no anclado: rodante por fecha.
      const last = await lastResolvedDate(prisma, it.id);
      let nextDue = last ? nextMaintDue(it, last) : firstMaintDue(it, today);
      if (nextDue < today) nextDue = firstMaintDue(it, today);
      let guard = 0;
      while (guard++ < 90 && (await prisma.doseOccurrence.findFirst({ where: { itemId: it.id, periodKey: nextDue }, select: { id: true } }))) {
        nextDue = nextMaintDue(it, nextDue);
        if (nextDue < today) nextDue = today;
      }
      await createMaintenanceNext(prisma, it, nextDue);
    }
  }
}

// Asegura generación de hoy..+horizonte. Maintenance: rodante. Resto: grilla + MISSED de lo vencido.
export async function ensureGenerated(prisma: any, today: string, horizonDays = 7) {
  await generateOccurrences(prisma, today, addDays(today, horizonDays), today);
  await ensureMaintenanceRolling(prisma, today);
  // Solo NO-maintenance: lo pendiente vencido pasa a MISSED. Maintenance queda PENDING (atrasado pero abierto).
  const maintItems = (await prisma.item.findMany({ where: { active: true }, select: { id: true, category: true } })).filter(isMaintenance).map((i: any) => i.id);
  await prisma.doseOccurrence.updateMany({
    where: { status: "PENDING", dueDate: { lt: today }, itemId: { notIn: maintItems } },
    data: { status: "MISSED" },
  });
}

// Al editar el plan de un item: borra sus occurrences FUTURAS pendientes (no override) y regenera.
export async function regenerateFuture(prisma: any, itemId: string, today: string, horizonDays = 7) {
  await prisma.doseOccurrence.deleteMany({
    where: { itemId, status: "PENDING", overridden: false, dueDate: { gt: today } },
  });
  await generateOccurrences(prisma, today, addDays(today, horizonDays), today);
  await ensureMaintenanceRolling(prisma, today);
}
