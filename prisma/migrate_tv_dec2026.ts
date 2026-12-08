// Migración del plan tras la visita de alergias (dic 2026).
// - Comidas semanales/quincenales ancladas a un DÍA FIJO (mar/jue/sáb) con ventana de período.
// - Girasol y lino fuera del plan (inactivos, se conserva historial).
// - Lenteja 1/4 cdta. Cacahuete 50, stage-down. Pulpo pasa a maintenance de la mañana escalonado.
// Idempotente: se puede correr varias veces. Requiere START (fecha de inicio) por env o usa hoy.
import { prisma } from "../lib/db";
import { ensureGenerated } from "../lib/generate";
import { addDays, weekdayOfDay, madridDay } from "../lib/madrid";

const START = process.env.START || madridDay();
const APPLY = process.env.APPLY === "1";

const SUN = 0, MON = 1, TUE = 2, WED = 3, THU = 4, FRI = 5, SAT = 6;
const DAY = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];

// Fechas con weekday ∈ set, desde `from` hasta `to` inclusive.
function datesOn(from: string, to: string, set: number[]): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) if (set.includes(weekdayOfDay(d))) out.push(d);
  return out;
}
// Fechas cada día, [from..to].
function daily(from: string, to: string): string[] {
  const out: string[] = []; for (let d = from; d <= to; d = addDays(d, 1)) out.push(d); return out;
}

// --- Config de comidas por período ancladas a un día ---
const WEEKLY: Record<string, number> = {
  "main-pecana": TUE, "main-avellana": TUE, "main-nuez": TUE, "tw-castana": TUE, "tw-macadamia": TUE,
  "tw-pistacho": TUE, "tw-anacardo": TUE, "tw-almendra": TUE, "tw-brasil": TUE,
  "tf-yema": THU, "tf-clara": THU, "main-sesamo": THU, "tf-calabaza": THU, "tw-soja": THU, "tw-coco": THU, "wk-germen": THU,
  "wk-lenteja": SAT, "wk-garbanzo": SAT, "wk-atun": SAT, "main-bacalao": SAT, "wk-gamba": SAT, "wk-salmon": SAT,
};
const BIWEEKLY: Record<string, number> = {
  "wk-amapola": THU, "wk-chia": THU, "wk-pinon": THU, "wk-almeja": SAT,
};
const DOSE: Record<string, string> = { "wk-lenteja": "1/4 cdta" };
const DROP = ["wk-girasol", "wk-lino"];

async function main() {
  console.log(`START=${START} (${DAY[weekdayOfDay(START)]})  APPLY=${APPLY ? "SÍ" : "no (dry-run)"}`);
  const affected = new Set<string>();

  // 1) Semanales ancladas
  for (const [id, wd] of Object.entries(WEEKLY)) {
    const data: any = {
      category: "WEEKLY", recurrence: "WEEKLY", intervalDays: null,
      weekdays: JSON.stringify([wd]), specificDates: null, doseDays: "[]",
      frequency: `semanal (${DAY[wd]})`,
    };
    if (DOSE[id]) data.dose = DOSE[id];
    if (APPLY) await prisma.item.update({ where: { id }, data });
    affected.add(id);
    console.log(`WEEKLY  ${id} → ${DAY[wd]}${DOSE[id] ? " · dosis " + DOSE[id] : ""}`);
  }

  // 2) Quincenales ancladas
  for (const [id, wd] of Object.entries(BIWEEKLY)) {
    const data: any = {
      category: "BIWEEKLY", recurrence: "BIWEEKLY", intervalDays: null,
      weekdays: JSON.stringify([wd]), specificDates: null, doseDays: "[]",
      frequency: `cada 2 semanas (${DAY[wd]})`,
    };
    if (APPLY) await prisma.item.update({ where: { id }, data });
    affected.add(id);
    console.log(`BIWEEK  ${id} → ${DAY[wd]}`);
  }

  // 3) Fuera del plan
  for (const id of DROP) {
    if (APPLY) {
      await prisma.item.update({ where: { id }, data: { active: false } });
      await prisma.doseOccurrence.deleteMany({ where: { itemId: id, status: { in: ["PENDING", "POSTPONED"] } } });
    }
    affected.add(id);
    console.log(`DROP    ${id} → inactivo`);
  }

  // 4) Pulpo: maintenance de la mañana, 1 oz, diario 2 sem → 3x/sem (MXV) 4 sem → semanal (sáb)
  {
    const id = "tf-pulpo";
    const p1end = addDays(START, 13);           // 2 semanas diarias
    const p2start = addDays(START, 14), p2end = addDays(START, 41); // 4 semanas 3x/sem
    const dates = [...daily(START, p1end), ...datesOn(p2start, p2end, [MON, WED, FRI])];
    const data: any = {
      category: "WEEKLY", recurrence: "SPECIFIC_DATES", intervalDays: null,
      weekdays: JSON.stringify([SAT]), specificDates: JSON.stringify(dates), doseDays: "[]",
      dose: "1 oz (30 g)", doseLevels: "[]", cycleStartDay: null, times: "[]",
      frequency: "diario 2 sem → 3x/sem 4 sem → semanal (sáb)",
      rule: "Mañana (maintenance). 1 oz. Tras el esquema escalonado, semanal los sábados.",
    };
    if (APPLY) {
      await prisma.item.update({ where: { id }, data });
      await prisma.itemSlot.updateMany({ where: { itemId: id }, data: { time: null } }); // pasa a mañana (sin hora fija)
    }
    affected.add(id);
    console.log(`PULPO   ${id} → ${dates.length} fechas (diario+3x), luego sáb. 1ª=${dates[0]} última=${dates[dates.length - 1]}`);
  }

  // 5) Cacahuete (stage-down, sigue TREATMENT): 50, L-X-V 8 sem → L-J 8 sem → semanal (mié)
  {
    const id = "tf-cacahuete";
    const p1end = addDays(START, 55);           // 8 semanas L/X/V
    const p2start = addDays(START, 56), p2end = addDays(START, 111); // 8 semanas L/J
    const p3start = addDays(START, 112), p3end = addDays(START, 112 + 365); // luego miércoles ~1 año
    const dates = [
      ...datesOn(START, p1end, [MON, WED, FRI]),
      ...datesOn(p2start, p2end, [MON, THU]),
      ...datesOn(p3start, p3end, [WED]),
    ];
    const data: any = {
      category: "TREATMENT", recurrence: "SPECIFIC_DATES", intervalDays: null,
      weekdays: JSON.stringify([WED]), specificDates: JSON.stringify(dates), doseDays: "[]",
      dose: "50 cacahuetes", doseLevels: "[]", cycleStartDay: null, times: JSON.stringify(["16:45"]),
      frequency: "L-X-V 8 sem → L-J 8 sem → semanal (mié)",
      rule: "Stage down (treatment): tarde, ≥4 h tras maintenance, 1 h de reposo (sin ejercicio/ducha/dormir), en día distinto a las maintenance semanales · sin tope · mantequilla JIF: 1 cda + 1 cdta ≈ (ajustar a 50) · enjuagar boca y beber agua.",
    };
    if (APPLY) {
      await prisma.item.update({ where: { id }, data });
      await prisma.itemSlot.updateMany({ where: { itemId: id, active: true }, data: { time: "16:45" } });
    }
    affected.add(id);
    console.log(`CACAHU  ${id} → ${dates.length} fechas. L/X/V→${p1end} | L/J→${p2end} | mié desde ${p3start}. 1ª=${dates[0]}`);
  }

  // 6) Reset de tomas abiertas de los afectados y regeneración
  if (APPLY) {
    await prisma.doseOccurrence.deleteMany({ where: { itemId: { in: [...affected] }, status: { in: ["PENDING", "POSTPONED"] } } });
    await ensureGenerated(prisma, START);
  }

  // 7) Dump del calendario resultante (próximas tomas por comida)
  console.log("\n===== CALENDARIO RESULTANTE (próximas tomas) =====");
  const items = await prisma.item.findMany({
    where: { id: { in: [...affected] } },
    include: { occurrences: { where: { dueDate: { gte: START } }, orderBy: { dueDate: "asc" }, take: 6 } },
    orderBy: [{ category: "asc" }, { id: "asc" }],
  });
  for (const it of items) {
    const occ = it.occurrences.map((o) => `${o.dueDate}(${DAY[weekdayOfDay(o.dueDate)]})`).join(" ");
    console.log(`[${it.category}] ${it.active ? "" : "(off) "}${it.name.padEnd(28)} ${it.frequency.padEnd(34)} → ${occ || "—"}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => process.exit(0));
